import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { PlannedSlice, RunnerEvent } from '@graph-execution-cloud/contracts';
import { AiWait, type AiProbeResult } from '../engine/ai-wait.js';
import { AsyncQueue } from '../engine/queue.js';
import { RestartingEngine, type Retry } from '../engine/restarts.js';
import type { EngineEvent, EngineHandle } from '../engine/types.js';
import { repoDir } from '../repos.js';
import { repoConfig, sh, tempDir, testContext, writeFiles } from '../test/helpers.js';
import { runPhase } from './run.js';
import { wrapUpSlices } from './wrap-up-slices.js';

const slice = (seq: number, parentSeq: number | null, repos: string[]): PlannedSlice => ({
  seq,
  title: `Slice ${seq}`,
  summary: `What slice ${seq} builds works.`,
  parentSeq,
  repos,
});

describe('task restarts, slice outcome (R9)', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
  });
  afterEach(() => {
    t.cleanup();
    vi.restoreAllMocks();
  });

  /** One slice of three independent tasks (`oneSlice`), or three slices: 1 → 3 and 2 alone, two tasks each. */
  async function setUp(scenario: Record<string, unknown>, oneSlice: boolean) {
    const repo = repoConfig({ headBranch: 'gx/run_test' });
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repo],
      scenario: { taskSeconds: 0.1, ...scenario },
      agentsAtOnce: 3,
    });
    const dir = repoDir(ctx, repo.fullName);
    await sh(['init', '--quiet', '-b', repo.headBranch, dir]);
    writeFiles(dir, { 'README.md': '# api\n' });
    await sh(['add', '-A'], dir);
    await sh(['commit', '--quiet', '-m', 'Initial commit'], dir);
    ctx.config.repos[0]!.baseSha = await sh(['rev-parse', 'HEAD'], dir);
    const r = [repo.runRepoId];
    ctx.state.slices = oneSlice
      ? [slice(1, null, r)]
      : [slice(1, null, r), slice(2, null, r), slice(3, 1, r)];
    const plan: [string, number][] = oneSlice
      ? [['1', 1], ['2', 1], ['3', 1]]
      : [['1', 1], ['2', 2], ['3', 3]];
    for (const [id, s] of plan)
      ctx.state.tasks.set(id, {
        engineTaskId: id,
        runRepoId: repo.runRepoId,
        title: `Task ${id}`,
        spec: `Spec ${id}`,
        dependsOn: [],
        sliceSeq: s,
        state: 'not_started',
      });
    return { ctx, events, dir, repo };
  }

  const taskEvents = (events: RunnerEvent[], id: string) =>
    events.filter(
      (e): e is Extract<RunnerEvent, { type: 'task_state' }> =>
        e.type === 'task_state' && e.engineTaskId === id,
    );

  it('restarts a failing task up to 3 attempts, then it is not_done, the slice fails and its merged tasks are bundled', async () => {
    const { ctx, events } = await setUp({ failTask: 2 }, true);
    await runPhase(ctx);
    expect(ctx.state.tasks.get('2')).toMatchObject({ state: 'not_done', attempt: 3 });
    expect(ctx.state.tasks.get('1')).toMatchObject({ state: 'merged' });
    expect(ctx.state.tasks.get('3')).toMatchObject({ state: 'merged' });
    expect(ctx.state.tasks.get('1')!.attempt ?? 1).toBe(1);
    // The server sees each restart: not_started with the new attempt.
    expect(
      taskEvents(events, '2')
        .filter((e) => e.state === 'not_started')
        .map((e) => e.attempt),
    ).toEqual([2, 3]);
    expect(ctx.state.sliceStates?.['1']).toMatchObject({ state: 'failed' });
    expect(ctx.state.notDone).toEqual(['2']);

    const { slices } = await wrapUpSlices(ctx);
    // The failed slice's merged tasks (1 and 3) are bundled for its draft PR.
    expect(slices[0]!.bundleKey).not.toBeNull();
    const heads = await sh(
      ['log', '--format=%s', 'gx/run_test-s1'],
      repoDir(ctx, ctx.config.repos[0]!.fullName),
    );
    expect(heads.split('\n')).toEqual(expect.arrayContaining(['Task 1', 'Task 3']));
    expect(heads).not.toContain('Task 2');
  });

  it('puts the earlier failure reasons in the restarted task’s prompt', async () => {
    const { ctx } = await setUp({ failTask: 2, failTaskAttempts: 1 }, true);
    await runPhase(ctx);
    const folder = `${t.dir}/slices/s1/.gx-fake-engine/tasks/api/2.json`;
    const spec = JSON.parse(await import('node:fs').then((fs) => fs.readFileSync(folder, 'utf8'))) as {
      content: string;
    };
    expect(spec.content).toContain('## Earlier attempts failed');
    expect(spec.content).toContain('Attempt 1: Fake failure');
  });

  it('failTaskAttempts: 2 → the task merges on attempt 3 and the slice passes', async () => {
    const { ctx } = await setUp({ failTask: 1, failTaskAttempts: 2 }, true);
    await runPhase(ctx);
    expect(ctx.state.tasks.get('1')).toMatchObject({ state: 'merged', attempt: 3 });
    expect(ctx.state.sliceStates?.['1']).toMatchObject({ state: 'passed' });
    expect(ctx.state.notDone).toEqual([]);
  });

  it('a failed slice skips its child; a sibling slice passes', async () => {
    const { ctx } = await setUp({ failTask: 1 }, false);
    await runPhase(ctx);
    expect(ctx.state.sliceStates?.['1']).toMatchObject({ state: 'failed' });
    expect(ctx.state.sliceStates?.['3']).toMatchObject({
      state: 'skipped',
      reason: "Slice 1 didn't finish.",
    });
    expect(ctx.state.sliceStates?.['2']).toMatchObject({ state: 'passed' });
    expect(ctx.state.tasks.get('1')).toMatchObject({ state: 'not_done', attempt: 3 });
    expect(ctx.state.tasks.get('3')).toMatchObject({ state: 'not_done' });
  });

  describe('AI-unavailable failures', () => {
    /** A local gateway: `/v1/messages` answers 429 (Anthropic's rate limit error) while `limited()`. */
    let server: Server;
    let base: string;
    let calls = 0;
    let limited: (n: number) => boolean = () => false;
    beforeAll(async () => {
      server = createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          if (limited(++calls)) {
            res.writeHead(429, { 'content-type': 'application/json' });
            res.end(
              '{"type":"error","error":{"type":"rate_limit_error","message":"You have reached your usage limit."}}',
            );
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{"type":"message","content":[]}');
        });
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    });
    afterAll(() => new Promise<void>((r) => server.close(() => r())));
    beforeEach(() => {
      calls = 0;
    });

    /** The sandbox's AI wait on a test clock: sleeps are instant, the probe answers `probe`. */
    function testAiWait(
      ctx: Awaited<ReturnType<typeof setUp>>['ctx'],
      opts: { probe?: () => AiProbeResult; serverResetsAt?: Date } = {},
    ) {
      let t = Date.parse('2026-12-02T10:00:00Z');
      ctx.aiWait = new AiWait({
        now: () => new Date(t),
        sleep: async (ms) => {
          t += ms;
        },
        probe: async () => opts.probe?.() ?? { ok: true },
        serverResetsAt: () => opts.serverResetsAt,
        emit: (e) => ctx.api.emit(e),
        stopped: () => Boolean(ctx.state.stopReason),
      });
    }

    async function setUpAi() {
      const s = await setUp({}, true);
      s.ctx.config.gateway.anthropicBaseUrl = base;
      return s;
    }

    it('a 429 with no failure summary: the probe confirms it, and the task restarts at the same attempt, with no failure note, once the AI answers', async () => {
      // Every task's first call is limited (3 run at once), then the gateway answers. The check
      // after the failures still finds the limit; the probe after the wait doesn't.
      limited = (n) => n <= 3;
      const { ctx, events } = await setUpAi();
      const answers: AiProbeResult[] = [{ ok: false, status: 429 }];
      testAiWait(ctx, { probe: () => answers.shift() ?? { ok: true } });
      await runPhase(ctx);
      for (const id of ['1', '2', '3']) {
        expect(ctx.state.tasks.get(id)!.state).toBe('merged');
        expect(ctx.state.tasks.get(id)!.attempt ?? 1).toBe(1);
        expect(
          taskEvents(events, id)
            .filter((e) => e.state === 'not_started')
            .map((e) => e.attempt),
        ).toEqual([1]);
      }
      // As with the real engine, no failure summary came: the agent's output named the 429.
      expect(events.filter((e) => e.type === 'task_failure')).toEqual([]);
      expect(events.filter((e) => e.type.startsWith('ai_'))).toEqual([
        { type: 'ai_waiting', status: 429, step: 'task_agent' },
        { type: 'ai_resumed' },
      ]);
      const spec = JSON.parse(
        await import('node:fs').then((fs) =>
          fs.readFileSync(`${t.dir}/slices/s1/.gx-fake-engine/tasks/api/1.json`, 'utf8'),
        ),
      ) as { content: string };
      expect(spec.content).not.toContain('## Earlier attempts failed');
      expect(ctx.state.sliceStates?.['1']).toMatchObject({ state: 'passed' });
    });

    it('gives up: no finished, the tasks stay as they are until the cancel, which reports them not_done', async () => {
      limited = () => true;
      const { ctx, events } = await setUpAi();
      // The server says the limit resets in 7 h: the wait gives up at once.
      testAiWait(ctx, {
        probe: () => ({ ok: false, status: 429 }),
        serverResetsAt: new Date(Date.parse('2026-12-02T17:00:00Z')),
      });
      const emit = ctx.api.emit.bind(ctx.api);
      ctx.api.emit = (e: RunnerEvent) => {
        emit(e);
        // The server ends the run through its cancel path: `cancel` comes.
        if (e.type === 'ai_unavailable') {
          ctx.state.stopReason = 'user_cancelled';
          ctx.state.stopped = true;
        }
      };
      await runPhase(ctx);
      expect(ctx.state.aiUnavailable).toBe(true);
      expect(events.filter((e) => e.type.startsWith('ai_'))).toEqual([
        { type: 'ai_waiting', status: 429, step: 'task_agent' },
        { type: 'ai_unavailable', waitedMs: 0 },
      ]);
      // The tasks were not_started (same attempt) while waiting; the cancel reported them not done.
      for (const id of ['1', '2', '3']) {
        expect(taskEvents(events, id).map((e) => [e.state, e.attempt])).toEqual([
          ['running', undefined],
          ['not_done', undefined],
          ['not_started', 1],
          ['not_done', undefined],
        ]);
        expect(ctx.state.tasks.get(id)).toMatchObject({ state: 'not_done' });
        expect(ctx.state.tasks.get(id)!.attempt ?? 1).toBe(1);
      }
      // The slice didn't end: no failed state, so a resume builds it again.
      expect(ctx.state.sliceStates?.['1']?.state).toBe('running');
      expect(events.some((e) => e.type === 'slice_state' && e.state === 'failed')).toBe(false);
    });
  });

  describe('RestartingEngine', () => {
    /** An engine run that sends `events`, then `finished` with `notDone`. */
    function scripted(events: EngineEvent[], notDone: string[]): EngineHandle {
      const q = new AsyncQueue<EngineEvent>();
      for (const e of events) q.push(e);
      q.push({ type: 'finished', notDone });
      q.end();
      return {
        events: q,
        resolve: async () => {},
        hardStop: async () => {},
        snapshotDir: () => t.dir,
      };
    }
    const ran = (id: string): EngineEvent => ({ type: 'task_state', engineTaskId: id, state: 'running' });
    const failed = (id: string, cause: string): EngineEvent[] => [
      ran(id),
      { type: 'task_failure', engineTaskId: id, cause, verdict: 'likely_to_work' },
      { type: 'task_state', engineTaskId: id, state: 'not_done' },
    ];
    const merged = (id: string): EngineEvent[] => [
      ran(id),
      { type: 'task_state', engineTaskId: id, state: 'merged' },
    ];
    const aiWait = (outcome: AiProbeResult[] = [], start = 0) => {
      const events: string[] = [];
      const answers = [...outcome];
      const probe = { calls: 0 };
      let now = start;
      const sleeps: number[] = [];
      return {
        events,
        probe,
        sleeps,
        wait: new AiWait({
          now: () => new Date(now),
          sleep: async (ms) => {
            sleeps.push(ms);
            now += ms;
          },
          probe: async () => {
            probe.calls++;
            return answers.shift() ?? { ok: true };
          },
          serverResetsAt: () => undefined,
          emit: (e) => events.push(e.type),
          stopped: () => false,
        }),
      };
    };
    /** A task that ran and ended not done with `output` as its agent's last lines, and no `task_failure`. */
    const unexplained = (id: string, output: string[] = [], source = 'Coder'): EngineEvent[] => [
      ran(id),
      ...output.map(
        (text): EngineEvent => ({
          type: 'transcript_line',
          engineTaskId: id,
          line: { kind: 'agent', text, source },
        }),
      ),
      { type: 'task_state', engineTaskId: id, state: 'not_done' },
    ];
    async function drain(engine: RestartingEngine) {
      const out: EngineEvent[] = [];
      for await (const e of engine.events) out.push(e);
      return out;
    }

    it('an AI-unavailable failure restarts at the same attempt, without its note; a real one still increments', async () => {
      const runs: EngineHandle[] = [
        scripted([...failed('1', 'Tests failed: 2 of 10'), ...merged('2')], ['1']),
        scripted(failed('1', 'API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}'), ['1']),
        scripted(merged('1'), []),
      ];
      const retries: (Retry | null)[] = [];
      const w = aiWait();
      const engine = new RestartingEngine(
        async (retry) => {
          retries.push(retry);
          return runs.shift()!;
        },
        [
          { id: '1', state: 'not_started' },
          { id: '2', state: 'not_started' },
        ],
        w.wait,
      );
      await engine.begin();
      const events = await drain(engine);
      const restarts = events.filter(
        (e) => e.type === 'task_state' && e.state === 'not_started',
      );
      // Attempt 2 after the real failure; attempt 2 again after the AI one.
      expect(restarts.map((e) => (e as { attempt?: number }).attempt)).toEqual([2, 2]);
      expect(engine.attemptOf('1')).toBe(2);
      // The second restart's note holds only the real cause.
      const note = retries[2]!.notes.get('1')!;
      expect(note).toContain('Attempt 1: Tests failed');
      expect(note).not.toContain('529');
      expect(w.events).toEqual(['ai_waiting', 'ai_resumed']);
      expect(events.at(-1)).toEqual({ type: 'finished', notDone: [] });
    });

    it('restarts an AI-unavailable task even at attempt 3', async () => {
      const runs = [scripted(failed('1', 'API Error: Connection error. (cause: read ECONNRESET)'), ['1']), scripted(merged('1'), [])];
      const engine = new RestartingEngine(
        async () => runs.shift()!,
        [{ id: '1', state: 'not_started', attempt: 3 }],
        aiWait().wait,
      );
      await engine.begin();
      const events = await drain(engine);
      expect(engine.attemptOf('1')).toBe(3);
      expect(events.at(-1)).toEqual({ type: 'finished', notDone: [] });
    });

    it('when the wait gives up, ends with ai_unavailable and no finished, and starts nothing', async () => {
      let starts = 0;
      const engine = new RestartingEngine(
        async () => {
          starts++;
          return scripted(failed('1', 'Claude AI usage limit reached|1796306400'), ['1']);
        },
        [{ id: '1', state: 'not_started' }],
        // 1796306400 is 2026-12-03T14:00Z, far over 6 h from the test clock's 1970.
        aiWait().wait,
      );
      await engine.begin();
      const events = await drain(engine);
      expect(starts).toBe(1);
      expect(events.at(-1)).toEqual({ type: 'ai_unavailable' });
      expect(events.some((e) => e.type === 'finished')).toBe(false);
    });

    it('the task’s own output naming ECONNREFUSED is a normal failure: it spends its attempts', async () => {
      const cause = 'Tests failed: Error: connect ECONNREFUSED 127.0.0.1:5432';
      const runs = [
        scripted(failed('1', cause), ['1']),
        scripted(failed('1', cause), ['1']),
        scripted(failed('1', cause), ['1']),
      ];
      const w = aiWait();
      const engine = new RestartingEngine(async () => runs.shift()!, [{ id: '1', state: 'not_started' }], w.wait);
      await engine.begin();
      const events = await drain(engine);
      expect(engine.attemptOf('1')).toBe(3);
      expect(w.events).toEqual([]);
      expect(events.at(-1)).toEqual({ type: 'finished', notDone: ['1'] });
    });

    it('a real failure, then an AI one in the same attempt: no empty failure note', async () => {
      const runs = [
        scripted(
          [
            ...failed('1', 'Tests failed: 2 of 10'),
            { type: 'task_failure', engineTaskId: '1', cause: 'API Error: 429', verdict: 'likely_to_work' },
          ],
          ['1'],
        ),
        scripted(merged('1'), []),
      ];
      const retries: (Retry | null)[] = [];
      const engine = new RestartingEngine(
        async (retry) => {
          retries.push(retry);
          return runs.shift()!;
        },
        [{ id: '1', state: 'not_started' }],
        aiWait().wait,
      );
      await engine.begin();
      await drain(engine);
      expect(engine.attemptOf('1')).toBe(1);
      expect(retries[1]!.notes.has('1')).toBe(false);
    });

    describe('a failure with no AI-unavailable cause (the engine’s summary is an AI call too)', () => {
      it('unexplained, and the probe finds the limit: restarts at the same attempt once the AI answers', async () => {
        const runs = [scripted(unexplained('1', ['Working on it…']), ['1']), scripted(merged('1'), [])];
        const retries: (Retry | null)[] = [];
        const w = aiWait([{ ok: false, status: 429 }]);
        const engine = new RestartingEngine(
          async (retry) => {
            retries.push(retry);
            return runs.shift()!;
          },
          [{ id: '1', state: 'not_started' }],
          w.wait,
        );
        await engine.begin();
        const events = await drain(engine);
        expect(engine.attemptOf('1')).toBe(1);
        expect(retries[1]!.notes.has('1')).toBe(false);
        expect(w.events).toEqual(['ai_waiting', 'ai_resumed']);
        expect(events.at(-1)).toEqual({ type: 'finished', notDone: [] });
      });

      it('unexplained, and the probe answers: a normal failure that spends an attempt', async () => {
        const runs = [scripted(unexplained('1'), ['1']), scripted(merged('1'), [])];
        const w = aiWait();
        const engine = new RestartingEngine(async () => runs.shift()!, [{ id: '1', state: 'not_started' }], w.wait);
        await engine.begin();
        await drain(engine);
        expect(w.probe.calls).toBe(1);
        expect(engine.attemptOf('1')).toBe(2);
        expect(w.events).toEqual([]);
      });

      it('Claude Code’s limit in the agent’s last output, under a summary in other words: waits until the reset the output names', async () => {
        // 1796306400 is 2026-12-03T14:00Z; the test clock is 2 h before it.
        const start = Date.parse('2026-12-03T12:00:00Z');
        const runs = [
          scripted(
            [
              ...unexplained('1', ['Editing src/app.ts', 'Claude AI usage limit reached|1796306400']),
              { type: 'task_failure', engineTaskId: '1', cause: 'The agent stopped before finishing.', verdict: 'likely_to_work' },
            ],
            ['1'],
          ),
          scripted(merged('1'), []),
        ];
        const w = aiWait([{ ok: false }], start);
        const engine = new RestartingEngine(async () => runs.shift()!, [{ id: '1', state: 'not_started' }], w.wait);
        await engine.begin();
        await drain(engine);
        expect(engine.attemptOf('1')).toBe(1);
        // Until the reset plus a minute, then the probe answers.
        expect(w.sleeps).toEqual([2 * 3600_000 + 60_000]);
        expect(w.events).toEqual(['ai_waiting', 'ai_resumed']);
      });

      it('Codex’s limit in the agent’s last output, reset over 6 h away: ends with ai_unavailable', async () => {
        const runs = [
          scripted(
            unexplained('1', [
              "ERROR: You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again in 2 days 3 hours.",
            ]),
            ['1'],
          ),
        ];
        const w = aiWait([{ ok: false }]);
        const engine = new RestartingEngine(async () => runs.shift()!, [{ id: '1', state: 'not_started' }], w.wait);
        await engine.begin();
        const events = await drain(engine);
        expect(events.at(-1)).toEqual({ type: 'ai_unavailable' });
        expect(engine.attemptOf('1')).toBe(1);
      });

      it('the output names a limit but the probe answers (an agent quoting one): a normal failure', async () => {
        const runs = [
          scripted(
            [
              ...unexplained('1', ['$ grep -r "usage limit reached" src', 'src/limits.ts: usage limit reached']),
              { type: 'task_failure', engineTaskId: '1', cause: 'Tests failed: 2 of 10', verdict: 'likely_to_work' },
            ],
            ['1'],
          ),
          scripted(merged('1'), []),
        ];
        const retries: (Retry | null)[] = [];
        const w = aiWait();
        const engine = new RestartingEngine(
          async (retry) => {
            retries.push(retry);
            return runs.shift()!;
          },
          [{ id: '1', state: 'not_started' }],
          w.wait,
        );
        await engine.begin();
        await drain(engine);
        expect(w.probe.calls).toBe(1);
        expect(engine.attemptOf('1')).toBe(2);
        expect(retries[1]!.notes.get('1')).toContain('Tests failed: 2 of 10');
      });

      it('a real failure whose checks’ output quotes a limit: no probe, it spends an attempt', async () => {
        const runs = [
          scripted(
            [
              ...unexplained('1', ['FAIL limits.spec.ts: expected "Claude AI usage limit reached"'], 'Checks round 1'),
              { type: 'task_failure', engineTaskId: '1', cause: 'Tests failed: 1 of 10', verdict: 'likely_to_work' },
            ],
            ['1'],
          ),
          scripted(merged('1'), []),
        ];
        const w = aiWait();
        const engine = new RestartingEngine(async () => runs.shift()!, [{ id: '1', state: 'not_started' }], w.wait);
        await engine.begin();
        await drain(engine);
        expect(w.probe.calls).toBe(0);
        expect(engine.attemptOf('1')).toBe(2);
      });
    });

    it('without an AiWait, an AI-unavailable failure counts as a normal one', async () => {
      const runs = [
        scripted(failed('1', 'API Error: 429'), ['1']),
        scripted(failed('1', 'API Error: 429'), ['1']),
        scripted(failed('1', 'API Error: 429'), ['1']),
      ];
      const engine = new RestartingEngine(async () => runs.shift()!, [{ id: '1', state: 'not_started' }]);
      await engine.begin();
      const events = await drain(engine);
      expect(engine.attemptOf('1')).toBe(3);
      expect(events.at(-1)).toEqual({ type: 'finished', notDone: ['1'] });
    });
  });
});

import type { RunnerEvent } from '@graph-execution-cloud/contracts';
import { AsyncQueue } from '../engine/queue.js';
import type {
  EngineAdapter,
  EngineEvent,
  EngineHandle,
} from '../engine/types.js';
import { handleAnswers } from '../questions.js';
import { repoDir } from '../repos.js';
import {
  oneSlice,
  repoConfig,
  sh,
  tempDir,
  testContext,
  writeFiles,
} from '../test/helpers.js';
import {
  engineGraphEvent,
  onEscalation,
  redactDeep,
  runPhase,
  setEscalationHandler,
} from './run.js';
import { sliceDir, sliceRepoDir } from './slices.js';

const scripted = vi.hoisted(() => ({ engine: null as EngineAdapter | null }));
vi.mock('../engine/index.js', async (importOriginal) => {
  const orig = await importOriginal<typeof import('../engine/index.js')>();
  return {
    ...orig,
    createEngine: (env: never, config: never) =>
      scripted.engine ?? orig.createEngine(env, config),
  };
});

const SECRET = 'sk_test_super_secret_value_123';

let t: ReturnType<typeof tempDir>;
beforeEach(() => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  t = tempDir();
  scripted.engine = null;
});
afterEach(() => {
  t.cleanup();
  setEscalationHandler();
  vi.restoreAllMocks();
});

/**
 * A context on a real git clone with tasks 1 and 2 in one slice (every run is sliced, run
 * redesign R8). `scripted`: no fake scenario (a test plays the engine's events itself).
 */
async function realContext(
  opts: {
    scenario?: Record<string, unknown>;
    scripted?: boolean;
    agentsAtOnce?: number;
    restore?: Parameters<typeof testContext>[0]['restore'];
    tasks?: boolean;
    workdir?: string;
  } = {},
) {
  const repo = repoConfig({ secrets: { STRIPE_KEY: SECRET } });
  const { ctx, events, uploads, progress } = testContext({
    workdir: opts.workdir ?? t.dir,
    repos: [repo],
    scenario: opts.scripted ? null : { taskSeconds: 0, ...opts.scenario },
    agentsAtOnce: opts.agentsAtOnce ?? 2,
    ...(opts.restore ? { restore: opts.restore } : {}),
  });
  const dir = repoDir(ctx, repo.fullName);
  await sh(['init', '--quiet', '-b', repo.headBranch, dir]);
  writeFiles(dir, { 'README.md': '# api\n' });
  await sh(['add', '-A'], dir);
  await sh(['commit', '--quiet', '-m', 'Initial commit'], dir);
  // The slice's worktree starts at the run's base: the initial commit.
  repo.baseSha = (await sh(['rev-parse', 'HEAD'], dir)).trim();
  const task = (id: string, title: string, dependsOn: string[] = []) => ({
    engineTaskId: id,
    runRepoId: repo.runRepoId,
    title,
    spec: `Spec ${id}`,
    dependsOn,
    state: 'not_started' as const,
  });
  if (opts.tasks !== false) {
    ctx.state.tasks.set('1', task('1', `Use ${SECRET} for payments`));
    ctx.state.tasks.set('2', task('2', 'Second', ['1']));
  }
  oneSlice(ctx);
  return { ctx, events, uploads, progress, dir };
}

/** An engine that plays back the events pushed into `queue`. */
function scriptedEngine() {
  const queue = new AsyncQueue<EngineEvent>();
  const handle: EngineHandle = {
    events: queue,
    resolve: vi.fn(async () => {}),
    hardStop: vi.fn(async () => {}),
    snapshotDir: () => t.dir,
  };
  scripted.engine = { start: vi.fn(async () => handle) };
  return { queue, handle };
}

const ofType = <T extends RunnerEvent['type']>(
  events: RunnerEvent[],
  type: T,
) =>
  events.filter((e): e is Extract<RunnerEvent, { type: T }> => e.type === type);

describe('runPhase', () => {
  it('forwards states, diffs and redacted transcripts in order and records notDone', async () => {
    const { ctx, events, uploads, dir } = await realContext();
    await runPhase(ctx);

    const forTask = (id: string) =>
      events
        .filter(
          (e) =>
            'engineTaskId' in e &&
            e.engineTaskId === id &&
            e.type !== 'task_activity',
        )
        .map((e) => (e.type === 'task_state' ? `state:${e.state}` : e.type));
    expect(forTask('2')).toEqual([
      'state:running',
      'task_diff',
      'state:validating',
      'state:merging',
      'state:merged',
      'task_transcript',
    ]);
    const merged = ofType(events, 'task_state').find(
      (e) => e.engineTaskId === '1' && e.state === 'merged',
    );
    expect(merged?.summary).toBe(
      'Added gx-fake/1.md for "Use •••• for payments".',
    );

    expect(ofType(events, 'task_transcript')).toEqual([
      {
        type: 'task_transcript',
        engineTaskId: '1',
        key: 'runs/test/transcripts/1',
      },
      {
        type: 'task_transcript',
        engineTaskId: '2',
        key: 'runs/test/transcripts/2',
      },
    ]);
    const t1 = uploads.find((u) => u.input.engineTaskId === '1')!;
    expect(t1.input).toEqual({ kind: 'transcript', engineTaskId: '1' });
    const lines = t1.body
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    expect(lines.map((l) => l.kind)).toEqual(['agent', 'tool', 'shell']);
    expect(lines[0].text).toBe('Reading the code for “Use •••• for payments”.');
    expect(
      JSON.stringify(events) + uploads.map((u) => u.body).join(''),
    ).not.toContain(SECRET);

    expect(ctx.state.notDone).toEqual([]);
    expect([...ctx.state.tasks.values()].map((x) => x.state)).toEqual([
      'merged',
      'merged',
    ]);
    // The tasks' commits are on the slice's branch.
    const branch = `${ctx.config.repos[0]!.headBranch}-s1`;
    expect((await sh(['log', '--format=%s', branch], dir)).split('\n')).toHaveLength(3);
    expect(ctx.engine).toBeDefined();
  });

  it('hands the engine the test cases, each with its repo’s folder (null for joint)', async () => {
    const { ctx } = await realContext({ scripted: true });
    const repo = ctx.config.repos[0]!;
    ctx.state.testCases = [
      { id: 'TP-1', title: 'One', steps: ['Open it'], expected: 'Shown', runRepoId: repo.runRepoId, slice: 1 },
      { id: 'TP-2', title: 'Two', steps: ['Run it'], expected: 'Done', runRepoId: null, slice: 1 },
    ];
    const { queue } = scriptedEngine();
    const done = runPhase(ctx);
    queue.push({ type: 'finished', notDone: [] });
    queue.end();
    await done;
    const opts = vi.mocked(scripted.engine!.start).mock.calls[0]![0];
    expect(opts.testCases).toEqual([
      { id: 'TP-1', title: 'One', steps: ['Open it'], expected: 'Shown', repoDir: sliceRepoDir(ctx, 1, repo.fullName), slice: 1 },
      { id: 'TP-2', title: 'Two', steps: ['Run it'], expected: 'Done', repoDir: null, slice: 1 },
    ]);
  });

  it('keeps the test plan’s verdicts by repo name, and the repo an open failure leaves not done', async () => {
    const { ctx, progress } = await realContext({ scenario: { testVerdicts: { 'TP-2': 'fail', 'TP-3': 'blocked' } } });
    const repo = ctx.config.repos[0]!;
    const tc = (id: string, runRepoId: string | null) => ({
      id,
      title: `Case ${id}`,
      steps: ['Open it'],
      expected: 'Shown',
      runRepoId,
      slice: 1,
    });
    ctx.state.testCases = [tc('TP-1', repo.runRepoId), tc('TP-2', repo.runRepoId), tc('TP-3', null)];
    await runPhase(ctx);
    expect(ctx.state.testPlan).toEqual({
      passed: 1,
      failed: 1,
      blocked: 1,
      waived: 0,
      cases: [
        { id: 'TP-1', title: 'Case TP-1', repo: repo.fullName, verdict: 'pass', slice: 1 },
        { id: 'TP-2', title: 'Case TP-2', repo: repo.fullName, verdict: 'fail', note: 'The fake tester says fail', slice: 1 },
        { id: 'TP-3', title: 'Case TP-3', repo: 'joint', verdict: 'blocked', note: 'The fake tester says blocked', slice: 1 },
      ],
    });
    expect(ctx.state.notDoneRepos).toEqual([
      { runRepoId: repo.runRepoId, reason: 'Test case TP-2 failed: Case TP-2 (The fake tester says fail)' },
    ]);
    // Every task merged: it's the repo that isn't done.
    expect(ctx.state.notDone).toEqual([]);
    expect(progress).toContain(`A test case still fails in ${repo.fullName}, so it isn’t done`);
  });

  it('accepts a tester’s failing case as it works now: the case is waived and the repo is done', async () => {
    const { ctx, events } = await realContext({
      scenario: {
        testVerdicts: { 'TP-1': 'fail' },
        reviewEscalate: { node: '@tester', findings: ['plan-TP-1'] },
      },
    });
    ctx.config.autonomy = 'ask';
    const repo = ctx.config.repos[0]!;
    ctx.state.testCases = [
      { id: 'TP-1', title: 'Case TP-1', steps: ['Open it'], expected: 'Shown', runRepoId: repo.runRepoId, slice: 1 },
    ];
    const done = runPhase(ctx);
    const q = await vi.waitFor(() => {
      const opened = ofType(events, 'question_opened')[0];
      if (!opened) throw new Error('no question yet');
      return opened;
    });
    expect(q.options.map((o) => o.id)).toEqual(['continue_as_planned', 'waive_cases']);
    await handleAnswers(ctx, {
      id: 'c1',
      type: 'answers',
      payload: {
        answers: [{ questionId: q.questionId, optionId: 'waive_cases', text: null, expired: false }],
      },
    });
    await done;
    expect(ctx.state.testPlan).toMatchObject({ waived: 1, failed: 0 });
    // The PR's Test plan row renders this case as `Waived — Accepted as it works now.`
    // (server `modules/prs/description.spec.ts`, the same case).
    expect(ctx.state.testPlan?.cases).toEqual([
      { id: 'TP-1', title: 'Case TP-1', repo: repo.fullName, verdict: 'waived', note: 'Accepted as it works now.', slice: 1 },
    ]);
    // No open failure: the repo is done.
    expect(ctx.state.notDoneRepos ?? []).toEqual([]);
    expect(ofType(events, 'decision_made')).toEqual([
      expect.objectContaining({ action: 'waive_cases', decidedBy: 'user', questionId: q.questionId }),
    ]);
  });

  it('sends a task’s failure summary redacted and cut to 500 characters', async () => {
    const { ctx, events } = await realContext({ scripted: true });
    const { queue } = scriptedEngine();
    const done = runPhase(ctx);
    queue.push({
      type: 'task_failure',
      engineTaskId: '1',
      cause: `The key ${SECRET} was refused`,
      verdict: 'unlikely_to_help',
    });
    queue.push({
      type: 'task_failure',
      engineTaskId: '2',
      cause: 'x'.repeat(600),
      verdict: null,
    });
    queue.push({ type: 'finished', notDone: ['1', '2'] });
    queue.end();
    await done;
    const failures = ofType(events, 'task_failure');
    expect(failures[0]).toEqual({
      type: 'task_failure',
      engineTaskId: '1',
      cause: 'The key •••• was refused',
      verdict: 'unlikely_to_help',
    });
    expect(failures[1]!.cause).toHaveLength(500);
    expect(failures[1]!.verdict).toBeNull();
  });

  it('redacts the verdicts', async () => {
    const { ctx } = await realContext({ scripted: true });
    const repo = ctx.config.repos[0]!;
    ctx.state.testCases = [
      { id: 'TP-1', title: 'Pay', steps: ['Pay'], expected: 'Paid', runRepoId: repo.runRepoId, slice: 1 },
    ];
    const { queue } = scriptedEngine();
    const done = runPhase(ctx);
    const dir = sliceRepoDir(ctx, 1, repo.fullName);
    queue.push({
      type: 'finished',
      notDone: [],
      testPlan: [{ id: 'TP-1', title: 'Pay', repoDir: dir, verdict: 'fail', note: `Used ${SECRET}` }],
      notDoneRepos: [{ repoDir: dir, reason: `Test case TP-1 failed: Pay (Used ${SECRET})` }],
    });
    queue.end();
    await done;
    expect(JSON.stringify(ctx.state.testPlan) + JSON.stringify(ctx.state.notDoneRepos)).not.toContain(SECRET);
    expect(ctx.state.testPlan?.cases[0]).toMatchObject({ repo: repo.fullName, verdict: 'fail' });
  });

  it('records the tasks that are not done', async () => {
    const { ctx } = await realContext({ scenario: { failTask: 1 } });
    await runPhase(ctx);
    expect(ctx.state.notDone).toEqual(['1', '2']);
  });

  it('a failed task ends the engine run without a hold: the run phase returns with the failed tasks not done', async () => {
    const { ctx, events } = await realContext({ scenario: { failTask: 2 } });
    ctx.state.tasks.set('3', {
      engineTaskId: '3',
      runRepoId: ctx.config.repos[0]!.runRepoId,
      title: 'Third',
      spec: 'Spec 3',
      dependsOn: ['2'],
      state: 'not_started',
    });
    await runPhase(ctx);
    expect(ctx.state.notDone.sort()).toEqual(['2', '3']);
    expect(ctx.state.tasks.get('1')!.state).toBe('merged');
    expect(events.some((e) => (e.type as string) === 'retry_hold')).toBe(false);
  });

  it('reports an escalation through the replaceable hook, redacted', async () => {
    const { ctx, events } = await realContext({ scripted: true });
    const { queue } = scriptedEngine();
    const escalation: Extract<EngineEvent, { type: 'escalation' }> = {
      type: 'escalation',
      escalationId: '0190a3b4-0000-7000-8000-0000000000aa',
      engineTaskId: '1',
      category: 'spec',
      source: 'agent',
      findings: [],
      cases: [],
      reason: `The key ${SECRET} is wrong.`,
      evidence: [{ type: 'spec', quote: 'Use the key.' }],
    };
    queue.push(escalation);
    queue.push({ type: 'finished', notDone: [] });
    await runPhase(ctx);
    expect(ofType(events, 'escalation_opened')).toEqual([
      {
        type: 'escalation_opened',
        escalationId: escalation.escalationId,
        engineTaskId: '1',
        category: 'spec',
        reason: 'The key •••• is wrong.',
        evidence: escalation.evidence,
      },
    ]);

    const replaced = vi.fn(async () => {});
    setEscalationHandler(replaced);
    expect(onEscalation).toBe(replaced);
    const other = await realContext({ scripted: true, workdir: `${t.dir}/second` });
    const second = scriptedEngine();
    second.queue.push(escalation);
    second.queue.push({ type: 'finished', notDone: [] });
    await runPhase(other.ctx);
    expect(replaced).toHaveBeenCalledWith(other.ctx, escalation);
    expect(ofType(other.events, 'escalation_opened')).toEqual([]);
  });

  it('passes the slice’s tasks, limits and resume flag to the engine', async () => {
    const { ctx } = await realContext({
      scripted: true,
      tasks: false,
      agentsAtOnce: 3,
      restore: { checkpointUrl: 'http://x', mergedEngineTaskIds: [] },
    });
    const repo = ctx.config.repos[0]!;
    ctx.state.tasks.set('1', {
      engineTaskId: '1',
      runRepoId: repo.runRepoId,
      title: 'A',
      spec: 'S',
      dependsOn: [],
      state: 'not_started',
    });
    oneSlice(ctx);
    const { queue } = scriptedEngine();
    queue.push({ type: 'finished', notDone: [] });
    await runPhase(ctx);
    const opts = vi.mocked(scripted.engine!.start).mock.calls[0]![0];
    expect(opts).toMatchObject({
      tasks: [
        {
          engineTaskId: '1',
          runRepoId: repo.runRepoId,
          title: 'A',
          spec: 'S',
          dependsOn: [],
          repoDir: sliceRepoDir(ctx, 1, repo.fullName),
        },
      ],
      concurrency: 3,
      workdir: sliceDir(ctx, 1),
      resume: true,
      scenario: null,
      testCases: [],
    });
  });

  it('passes each repo’s setup to the engine, keyed by its slice worktree', async () => {
    const { ctx } = await realContext({ scripted: true, tasks: false });
    const repo = ctx.config.repos[0]!;
    const spec = {
      runtime: {},
      install: ['pnpm i'],
      build: ['pnpm build'],
      lint: [],
      test: ['pnpm test'],
      env: {},
      secrets: [],
    };
    ctx.state.setups.set(repo.runRepoId, {
      spec,
      baselineFailures: [{ name: 'auth.spec', secrets: [] }],
      source: 'repo_file',
    });
    ctx.state.tasks.set('1', {
      engineTaskId: '1',
      runRepoId: repo.runRepoId,
      title: 'A',
      spec: 'S',
      dependsOn: [],
      state: 'not_started',
    });
    oneSlice(ctx);
    const { queue } = scriptedEngine();
    queue.push({ type: 'finished', notDone: [] });
    await runPhase(ctx);
    const opts = vi.mocked(scripted.engine!.start).mock.calls[0]![0];
    expect(opts.setups).toEqual(
      new Map([
        [
          sliceRepoDir(ctx, 1, repo.fullName),
          { spec, baselineFailures: [{ name: 'auth.spec', secrets: [] }], env: { ...repo.secrets, CI: 'true' } },
        ],
      ]),
    );
  });
});

describe('engineGraphEvent', () => {
  const graph = {
    nodes: [{ id: '1', title: 'One', status: 'running', provider: 'claude' }],
    edges: [{ from: '1', to: '@gate' }],
  };

  it('passes a graph through as the engine_graph event, extra fields kept', () => {
    expect(engineGraphEvent('rr-1', graph)).toEqual({
      type: 'engine_graph',
      runRepoId: 'rr-1',
      graph,
    });
  });

  it('leaves out a graph the server would refuse', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    expect(engineGraphEvent('rr-1', { nodes: 'no' })).toBeNull();
    const big = {
      nodes: Array.from({ length: 1500 }, (_, i) => ({
        id: String(i),
        title: 'x'.repeat(500),
        status: 'pending',
      })),
      edges: [],
    };
    expect(engineGraphEvent('rr-1', big)).toBeNull();
    vi.restoreAllMocks();
  });

  it('redacts the secrets in every string', () => {
    expect(
      redactDeep({ nodes: [{ title: 'use s3cret-value', n: 1 }] }, [
        's3cret-value',
      ]),
    ).toEqual({ nodes: [{ title: 'use ••••', n: 1 }] });
  });
});

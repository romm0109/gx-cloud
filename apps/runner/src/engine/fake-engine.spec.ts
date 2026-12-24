import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { classifyAiFailure } from '../ai-unavailable.js';
import { AiUnavailableError } from '../agents/fake-llm.js';
import type { FakeScenario } from '../agents/scenario.js';
import { sh, tempDir, writeFiles } from '../test/helpers.js';
import { FakeEngine, STATE_FILE } from './fake-engine.js';
import { createEngine } from './index.js';
import { RealEngine } from './real-engine.js';
import type { EngineEvent, EngineHandle, EngineTaskSpec } from './types.js';

let t: ReturnType<typeof tempDir>;
let repo: string;

beforeEach(async () => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  t = tempDir();
  repo = join(t.dir, 'repos', 'acme', 'api');
  await sh(['init', '--quiet', '-b', 'gx/run_test', repo]);
  writeFiles(repo, { 'README.md': '# api\n' });
  await sh(['add', '-A'], repo);
  await sh(['commit', '--quiet', '-m', 'Initial commit'], repo);
});
afterEach(() => {
  t.cleanup();
  vi.restoreAllMocks();
});

function tasks(
  n = 3,
  deps: Record<string, string[]> = { '2': ['1'], '3': ['1'] },
): EngineTaskSpec[] {
  return Array.from({ length: n }, (_, i) => {
    const id = String(i + 1);
    return {
      engineTaskId: id,
      runRepoId: 'rr-1',
      repoDir: repo,
      title: `Task ${id}`,
      spec: `Spec line of ${id}.\nMore.`,
      dependsOn: deps[id] ?? [],
    };
  });
}

const scenario = (over: Partial<FakeScenario> = {}): FakeScenario => ({
  taskSeconds: 0,
  ...over,
});

async function start(
  opts: {
    scenario?: FakeScenario;
    concurrency?: number;
    resume?: boolean;
    doneTasks?: string[];
    specs?: EngineTaskSpec[];
  } = {},
) {
  const handle = await new FakeEngine().start({
    tasks: opts.specs ?? tasks(),
    concurrency: opts.concurrency ?? 2,
    workdir: t.dir,
    resume: opts.resume ?? false,
    ...(opts.doneTasks ? { doneTasks: opts.doneTasks } : {}),
    scenario: opts.scenario ?? scenario(),
  });
  return handle;
}

/** Reads events until `until` matches (inclusive) or the stream ends. */
async function collect(
  handle: EngineHandle,
  events: EngineEvent[] = [],
  until?: (e: EngineEvent) => boolean,
) {
  const it = handle.events[Symbol.asyncIterator]();
  for (;;) {
    const r = await it.next();
    if (r.done) return events;
    events.push(r.value);
    if (until?.(r.value)) return events;
  }
}

const states = (events: EngineEvent[], id?: string) =>
  events
    .filter(
      (e): e is Extract<EngineEvent, { type: 'task_state' }> =>
        e.type === 'task_state',
    )
    .filter((e) => !id || e.engineTaskId === id)
    .map((e) => (id ? e.state : `${e.engineTaskId}:${e.state}`));

const finished = (events: EngineEvent[]) =>
  events.find((e) => e.type === 'finished') as Extract<
    EngineEvent,
    { type: 'finished' }
  >;

describe('FakeEngine', () => {
  it('labels transcript lines: Coder, Checks round 1, and a fix round when the scenario has one', async () => {
    const sources = (events: EngineEvent[]) =>
      events
        .filter((e) => e.type === 'transcript_line' && e.engineTaskId === '1')
        .map((e) => (e as { line: { source?: string } }).line.source);
    expect(sources(await collect(await start()))).toEqual([
      'Coder',
      'Coder',
      'Checks round 1',
    ]);
    const events = await collect(
      await start({ scenario: scenario({ fixRound: true }) }),
    );
    expect(sources(events)).toEqual([
      'Coder',
      'Coder',
      'Checks round 1',
      'Fix round 1',
      'Checks round 2',
    ]);
  });

  it('fails the checks on baselineFailingTests without failing any task', async () => {
    const events = await collect(
      await start({ scenario: scenario({ baselineFailingTests: ['auth.spec'] }) }),
    );
    const lines = events
      .filter((e) => e.type === 'transcript_line' && e.engineTaskId === '1')
      .map((e) => (e as { line: { text: string } }).line.text);
    expect(lines.some((l) => l.includes('FAIL auth.spec'))).toBe(true);
    expect(states(events)).toContain('1:merged');
    expect(states(events).some((x) => x.endsWith(':not_done'))).toBe(false);
  });

  it('runs 1 first, then 2 and 3 together, one commit each', async () => {
    const events = await collect(await start());
    const s = states(events);
    expect(s.indexOf('1:merged')).toBeLessThan(s.indexOf('2:running'));
    expect(s.indexOf('3:running')).toBeLessThan(s.indexOf('2:merged'));
    for (const id of ['1', '2', '3']) {
      expect(states(events, id)).toEqual([
        'running',
        'validating',
        'merging',
        'merged',
      ]);
      expect(
        events
          .filter((e) => e.type === 'task_activity' && e.engineTaskId === id && !e.step)
          .map((e) => (e as { activity: string }).activity),
      ).toEqual([
        'Reading the code',
        `Editing gx-fake/${id}.md`,
        'running `npm test`',
      ]);
      expect(
        events
          .filter((e) => e.type === 'transcript_line' && e.engineTaskId === id)
          .map((e) => (e as { line: { kind: string } }).line.kind),
      ).toEqual(['agent', 'tool', 'shell']);
      expect(
        events.find((e) => e.type === 'task_diff' && e.engineTaskId === id),
      ).toEqual({
        type: 'task_diff',
        engineTaskId: id,
        linesAdded: 4,
        linesDeleted: 0,
        files: [{ path: `gx-fake/${id}.md`, added: 4, deleted: 0 }],
      });
    }
    const merged = events.find(
      (e) =>
        e.type === 'task_state' &&
        e.state === 'merged' &&
        e.engineTaskId === '2',
    );
    expect(merged).toMatchObject({
      summary: 'Added gx-fake/2.md for "Task 2".',
    });
    expect(finished(events)).toEqual({ type: 'finished', notDone: [] });
    expect(events.at(-1)?.type).toBe('finished');

    const subjects = (await sh(['log', '--format=%s'], repo)).split('\n');
    expect(subjects).toHaveLength(4);
    expect(subjects.slice(0, 3).sort()).toEqual(['Task 1', 'Task 2', 'Task 3']);
    expect(await sh(['rev-parse', '--abbrev-ref', 'HEAD'], repo)).toBe(
      'gx/run_test',
    );
    expect(readFileSync(join(repo, 'gx-fake/1.md'), 'utf8')).toBe(
      '# Task 1\n\nSpec line of 1.\nMore.\n',
    );
  });

  it('runs at most `concurrency` tasks at once', async () => {
    const events = await collect(
      await start({ concurrency: 1, specs: tasks(3, {}) }),
    );
    let running = 0;
    let max = 0;
    for (const e of events) {
      if (e.type !== 'task_state') continue;
      if (e.state === 'running') running++;
      if (e.state === 'merged') running--;
      max = Math.max(max, running);
    }
    expect(max).toBe(1);
  });

  it('escalates task 2 and goes idle while 3 finishes; continue finishes 2', async () => {
    const handle = await start({
      scenario: scenario({ escalate: { task: 2, category: 'spec' } }),
    });
    const events = await collect(handle, [], (e) => e.type === 'idle');
    const esc = events.find((e) => e.type === 'escalation') as Extract<
      EngineEvent,
      { type: 'escalation' }
    >;
    expect(esc).toMatchObject({
      engineTaskId: '2',
      category: 'spec',
      reason: 'The spec and the code disagree.',
      evidence: [{ type: 'spec', quote: 'Spec line of 2.' }],
    });
    expect(states(events, '2')).toEqual(['running', 'escalated']);
    expect(states(events, '3')).toContain('merged');
    expect(events.filter((e) => e.type === 'idle')).toHaveLength(1);

    await handle.resolve(esc.escalationId, {
      kind: 'continue',
      guidance: 'Follow the spec.',
    });
    const rest = await collect(handle);
    expect(states(rest, '2')).toEqual([
      'running',
      'validating',
      'merging',
      'merged',
    ]);
    expect(rest).toContainEqual({
      type: 'transcript_line',
      engineTaskId: '2',
      line: { kind: 'agent', text: 'Guidance: Follow the spec.' },
    });
    expect(finished(rest).notDone).toEqual([]);
  });

  it('drops an escalated task and its dependents', async () => {
    const specs = tasks(4, { '2': ['1'], '3': ['1'], '4': ['2'] });
    const handle = await start({
      specs,
      scenario: scenario({ escalate: { task: 2, category: 'plan' } }),
    });
    const events = await collect(handle, [], (e) => e.type === 'idle');
    const esc = events.find((e) => e.type === 'escalation') as Extract<
      EngineEvent,
      { type: 'escalation' }
    >;
    await handle.resolve(esc.escalationId, {
      kind: 'drop',
      engineTaskIds: ['2'],
    });
    const rest = await collect(handle);
    expect(states(rest)).toEqual(['2:dropped', '4:dropped']);
    expect(finished(rest).notDone).toEqual([]);
  });

  it('applies plan changes and continues the escalated task', async () => {
    const handle = await start({
      scenario: scenario({ escalate: { task: 2, category: 'plan' } }),
    });
    const events = await collect(handle, [], (e) => e.type === 'idle');
    const esc = events.find((e) => e.type === 'escalation') as Extract<
      EngineEvent,
      { type: 'escalation' }
    >;
    await handle.resolve(esc.escalationId, {
      kind: 'change',
      planChanges: [
        { op: 'edit', task: { engineTaskId: '2', title: 'Task 2, revised' } },
        {
          op: 'add',
          task: {
            engineTaskId: '4',
            title: 'Task 4',
            spec: 'New.',
            dependsOn: ['2'],
          },
        },
      ],
    });
    const rest = await collect(handle);
    expect(states(rest, '2').at(-1)).toBe('merged');
    expect(states(rest, '4')).toEqual([
      'running',
      'validating',
      'merging',
      'merged',
    ]);
    expect(
      rest.find(
        (e) =>
          e.type === 'task_state' &&
          e.engineTaskId === '2' &&
          e.state === 'merged',
      ),
    ).toMatchObject({
      summary: 'Added gx-fake/2.md for "Task 2, revised".',
    });
  });

  it('ends failTask not_done after its first activity line, and its dependents too', async () => {
    const events = await collect(
      await start({ scenario: scenario({ failTask: 1 }) }),
    );
    expect(states(events, '1')).toEqual(['running', 'not_done']);
    expect(
      events.filter(
        (e) =>
          e.type === 'task_activity' && e.engineTaskId === '1' && !e.step,
      ),
    ).toHaveLength(1);
    expect(finished(events).notDone).toEqual(['1', '2', '3']);
  });

  it('reports each step of a task whose first check fails', async () => {
    const events = await collect(
      await start({ scenario: scenario({ failChecks: 1 }) }),
    );
    const steps = events.flatMap((e) =>
      e.type === 'task_activity' && e.engineTaskId === '1' && e.step
        ? [e.step]
        : [],
    );
    expect(steps).toEqual([
      'Coding',
      'Running the checks round 1',
      'Fixing the review findings round 1',
      'Running the checks round 2',
      'Merging',
    ]);
    expect(states(events, '1')).toEqual([
      'running',
      'validating',
      'running',
      'validating',
      'merging',
      'merged',
    ]);
  });

  it('reports why failTask failed before it ends not_done', async () => {
    const events = await collect(
      await start({ scenario: scenario({ failTask: 1 }) }),
    );
    const i = events.findIndex((e) => e.type === 'task_failure');
    expect(events[i]).toEqual({
      type: 'task_failure',
      engineTaskId: '1',
      cause: 'Fake failure',
      verdict: 'likely_to_work',
    });
    const notDone = events.findIndex(
      (e) =>
        e.type === 'task_state' &&
        e.engineTaskId === '1' &&
        e.state === 'not_done',
    );
    expect(i).toBeLessThan(notDone);
  });

  it('with failTaskAttempts, fails only the first attempts and merges on resume', async () => {
    const failing = scenario({ failTask: 1, failTaskAttempts: 1 });
    const first = await collect(await start({ scenario: failing }));
    expect(states(first, '1')).toEqual(['running', 'not_done']);
    expect(first.filter((e) => e.type === 'task_failure')).toHaveLength(1);
    const saved = JSON.parse(readFileSync(join(t.dir, STATE_FILE), 'utf8'));
    expect(saved.tasks['1']).toMatchObject({
      state: 'not_done',
      failedAttempts: 1,
    });

    const again = await collect(
      await start({ scenario: failing, resume: true }),
    );
    expect(states(again, '1')).toEqual([
      'running',
      'validating',
      'merging',
      'merged',
    ]);
    expect(again.filter((e) => e.type === 'task_failure')).toHaveLength(0);
    expect(finished(again).notDone).toEqual([]);
  });

  it('without failTaskAttempts, failTask fails on resume too', async () => {
    const failing = scenario({ failTask: 1 });
    await collect(await start({ scenario: failing }));
    const again = await collect(
      await start({ scenario: failing, resume: true }),
    );
    expect(states(again, '1')).toEqual(['running', 'not_done']);
  });

  it('hardStop ends running tasks not_done at once', async () => {
    const handle = await start({ scenario: scenario({ taskSeconds: 30 }) });
    const events = await collect(handle, [], (e) => e.type === 'task_activity');
    await handle.hardStop();
    const rest = await collect(handle);
    expect(states(rest)).toEqual(['1:not_done', '2:not_done', '3:not_done']);
    expect(finished(rest).notDone).toEqual(['1', '2', '3']);
    expect(events.length).toBeGreaterThan(0);
  });

  it('persists states and keeps merged tasks on resume', async () => {
    await collect(await start({ scenario: scenario({ failTask: 2 }) }));
    const saved = JSON.parse(readFileSync(join(t.dir, STATE_FILE), 'utf8'));
    expect(saved.tasks['1'].state).toBe('merged');
    expect(saved.tasks['2'].state).toBe('not_done');

    const handle = await start({ resume: true });
    expect(handle.snapshotDir()).toBe(t.dir);
    const events = await collect(handle);
    expect(states(events, '1')).toEqual([]);
    expect(states(events, '3')).toEqual([]);
    expect(states(events, '2')).toEqual([
      'running',
      'validating',
      'merging',
      'merged',
    ]);
    expect(finished(events).notDone).toEqual([]);
  });

  it('on resume, raises again an escalation that was still waiting', async () => {
    const escalating = scenario({ escalate: { task: 2, category: 'spec' } });
    // Cut off while task 2 waits on its escalation (the sandbox is gone: no stop, no finish).
    const first = await start({ scenario: escalating });
    await collect(first, [], (e) => e.type === 'idle');
    const saved = JSON.parse(readFileSync(join(t.dir, STATE_FILE), 'utf8'));
    expect(saved.tasks['2'].state).toBe('escalated');

    const handle = await start({ scenario: escalating, resume: true });
    const events = await collect(handle, [], (e) => e.type === 'escalation');
    expect(events.at(-1)).toMatchObject({
      type: 'escalation',
      engineTaskId: '2',
    });
  });

  it('never drops events when the consumer is slow', async () => {
    const handle = await start({ specs: tasks(5, {}), concurrency: 5 });
    await new Promise((r) => setTimeout(r, 500));
    const events = await collect(handle);
    expect(states(events).filter((s) => s.endsWith(':merged'))).toHaveLength(5);
  });
});

describe('FakeEngine reviewers', () => {
  it('adds a node per custom reviewer and emits review_results with every reviewer', async () => {
    const handle = await new FakeEngine().start({
      tasks: tasks(),
      concurrency: 2,
      workdir: t.dir,
      resume: false,
      scenario: scenario(),
      reviewers: new Map([
        [repo, { reviewers: [{ id: 'security', name: 'Security review', blockAt: 'never' }] }],
      ]),
    });
    const events = await collect(handle);
    const graph = events
      .filter((e): e is Extract<EngineEvent, { type: 'engine_graph' }> => e.type === 'engine_graph')
      .at(-1)!.graph;
    expect(graph.nodes.find((n) => n.id === '@security')).toMatchObject({
      title: 'Security review',
      status: 'done',
    });
    expect(graph.edges).toContainEqual({ from: '@gate', to: '@security' });
    expect(graph.edges).toContainEqual({ from: '@security', to: '@fixer' });
    const results = events.filter((e) => e.type === 'review_results');
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ runRepoId: 'rr-1' });
    expect((results[0] as { reviewers: { id: string; block: string; status: string }[] }).reviewers.map((r) => [r.id, r.block, r.status])).toEqual([
      ['security', 'advice', 'reviewed'],
    ]);
    expect(events.at(-1)?.type).toBe('finished');
  });

  it('emits code and tester results when the repo has no reviewers file', async () => {
    const events = await collect(await start());
    const r = events.find((e) => e.type === 'review_results') as Extract<EngineEvent, { type: 'review_results' }>;
    expect(r.reviewers.map((x) => x.id)).toEqual(['code', 'tester']);
  });
});

describe('FakeEngine graph', () => {
  type GraphEvent = Extract<EngineEvent, { type: 'engine_graph' }>;
  const graphs = (events: EngineEvent[]) =>
    events.filter((e): e is GraphEvent => e.type === 'engine_graph');
  const statusOf = (g: GraphEvent, id: string) =>
    g.graph.nodes.find((n) => n.id === id)?.status;

  it('emits the tasks and the pipeline, with edges from the leaf tasks to the gate', async () => {
    const events = await collect(await start());
    const all = graphs(events);
    expect(all.length).toBeGreaterThan(2);
    expect(all.every((g) => g.runRepoId === 'rr-1')).toBe(true);
    const last = all.at(-1)!.graph;
    expect(last.nodes.map((n) => [n.id, n.title])).toEqual([
      ['1', 'Task 1'],
      ['2', 'Task 2'],
      ['3', 'Task 3'],
      ['@gate', 'validate'],
      ['@reviewer', 'code reviewer'],
      ['@tester', 'live tester'],
      ['@fixer', 'fixer'],
      ['@merge', 'result branch'],
    ]);
    expect(last.edges).toEqual([
      { from: '1', to: '2' },
      { from: '1', to: '3' },
      { from: '2', to: '@gate' },
      { from: '3', to: '@gate' },
      { from: '@gate', to: '@reviewer' },
      { from: '@gate', to: '@tester' },
      { from: '@reviewer', to: '@fixer' },
      { from: '@tester', to: '@fixer' },
      { from: '@fixer', to: '@merge' },
    ]);
    expect(
      last.nodes.every((n) => n.status === 'merged' || n.status === 'done'),
    ).toBe(true);
    // The graph comes before the run's end.
    expect(events.at(-1)?.type).toBe('finished');
  });

  it('steps the pipeline through pending, running and done after the tasks merge', async () => {
    const events = await collect(await start());
    const all = graphs(events);
    expect(statusOf(all[0]!, '@reviewer')).toBe('pending');
    const seq = all
      .map((g) => statusOf(g, '@reviewer'))
      .filter((s, i, a) => s !== a[i - 1]);
    expect(seq).toEqual(['pending', 'running', 'done']);
    const running = all.find((g) => statusOf(g, '@reviewer') === 'running')!;
    expect(['1', '2', '3'].map((id) => statusOf(running, id))).toEqual([
      'merged',
      'merged',
      'merged',
    ]);
    expect(statusOf(running, '@gate')).toBe('done');
    const reviewer = running.graph.nodes.find((n) => n.id === '@reviewer')!;
    expect(reviewer.startedAt).toEqual(expect.any(Number));
    expect(reviewer.endedAt).toBeUndefined();
    expect(
      all.at(-1)!.graph.nodes.find((n) => n.id === '@reviewer')!.endedAt,
    ).toEqual(expect.any(Number));
    // In order: the gate, then the reviewer and tester together, the fixer, the result branch.
    const started = (id: string) =>
      all.findIndex((g) => statusOf(g, id) === 'running');
    expect(started('@gate')).toBeLessThan(started('@reviewer'));
    expect(started('@reviewer')).toBe(started('@tester'));
    expect(started('@tester')).toBeLessThan(started('@fixer'));
    expect(started('@fixer')).toBeLessThan(started('@merge'));
  });

  it('emits a graph per repo with that repo’s tasks', async () => {
    const other = join(t.dir, 'repos', 'acme', 'web');
    const specs = [
      ...tasks(1),
      {
        ...tasks(1)[0]!,
        engineTaskId: '9',
        runRepoId: 'rr-2',
        repoDir: other,
        title: 'Task 9',
      },
    ];
    await sh(['init', '--quiet', '-b', 'gx/run_test', other]);
    writeFiles(other, { 'README.md': '# web\n' });
    await sh(['add', '-A'], other);
    await sh(['commit', '--quiet', '-m', 'Initial commit'], other);
    const all = graphs(await collect(await start({ specs })));
    const last = (id: string) =>
      all.filter((g) => g.runRepoId === id).at(-1)!.graph;
    expect(last('rr-2').nodes.map((n) => n.id)).toEqual([
      '9',
      '@gate',
      '@reviewer',
      '@tester',
      '@fixer',
      '@merge',
    ]);
    expect(last('rr-2').edges[0]).toEqual({ from: '9', to: '@gate' });
    expect(last('rr-1').nodes[0]!.id).toBe('1');
  });

  it('skips the pipeline when nothing merged', async () => {
    const all = graphs(
      await collect(await start({ scenario: scenario({ failTask: 1 }) })),
    );
    expect(all.some((g) => statusOf(g, '@gate') !== 'pending')).toBe(false);
  });
});

describe('createEngine', () => {
  it('makes the fake engine for ENGINE=fake and the real one for ENGINE=real', () => {
    const config = {
      provider: 'claude',
      strongModel: 'claude-opus-5-5',
      lightModel: 'claude-sonnet-5-5',
    } as const;
    expect(createEngine({ ENGINE: 'fake' }, config)).toBeInstanceOf(FakeEngine);
    expect(createEngine({ ENGINE: 'real' }, config)).toBeInstanceOf(RealEngine);
    expect(existsSync(join(t.dir, STATE_FILE))).toBe(false);
  });

  it('with resume and doneTasks, skips the done tasks and runs the rest, even without a state file', async () => {
    const handle = await start({ resume: true, doneTasks: ['1'] });
    const events = await collect(handle);
    const ran = events
      .filter((e) => e.type === 'task_state' && e.state === 'running')
      .map((e) => (e as { engineTaskId: string }).engineTaskId);
    expect(ran.sort()).toEqual(['2', '3']);
    const merged = events
      .filter((e) => e.type === 'task_state' && e.state === 'merged')
      .map((e) => (e as { engineTaskId: string }).engineTaskId);
    expect(merged.sort()).toEqual(['2', '3']);
    expect(events.at(-1)).toEqual({ type: 'finished', notDone: [] });
  });
});

describe('FakeEngine joint test cases', () => {
  it('tests joint cases once every repo is done; a failing joint case leaves every repo not done', async () => {
    const web = join(t.dir, 'repos', 'acme', 'web');
    await sh(['init', '--quiet', '-b', 'gx/run_test', web]);
    writeFiles(web, { 'README.md': '# web\n' });
    await sh(['add', '-A'], web);
    await sh(['commit', '--quiet', '-m', 'Initial commit'], web);
    const specs: EngineTaskSpec[] = [
      { engineTaskId: '1', runRepoId: 'rr-1', repoDir: repo, title: 'API', spec: 'API.', dependsOn: [] },
      { engineTaskId: '2', runRepoId: 'rr-2', repoDir: web, title: 'Web', spec: 'Web.', dependsOn: [] },
    ];
    const handle = await new FakeEngine().start({
      tasks: specs,
      concurrency: 2,
      workdir: t.dir,
      resume: false,
      scenario: scenario({ testVerdicts: { 'TP-2': 'fail' } }),
      testCases: [
        { id: 'TP-1', title: 'Pay', steps: ['Pay'], expected: 'Paid', repoDir: null },
        { id: 'TP-2', title: 'Checkout', steps: ['Check out'], expected: 'Ordered', repoDir: null },
      ],
    });
    const finished = (await collect(handle)).find((e) => e.type === 'finished');
    const reason = 'Test case TP-2 failed: Checkout (The fake tester says fail)';
    expect(finished).toMatchObject({
      testPlan: [
        { id: 'TP-1', verdict: 'pass' },
        { id: 'TP-2', verdict: 'fail' },
      ],
      notDoneRepos: [
        { repoDir: repo, reason },
        { repoDir: web, reason },
      ],
    });
  });
});

/** The last transcript line of task `id`. */
function lastOutput(events: EngineEvent[], id: string) {
  return events
    .filter(
      (e): e is Extract<EngineEvent, { type: 'transcript_line' }> =>
        e.type === 'transcript_line' && e.engineTaskId === id,
    )
    .at(-1)?.line;
}

describe('FakeEngine: an unavailable AI', () => {
  it('a task whose model call is unavailable ends not done with the provider’s message as its last output and no task_failure, as a real one does; the run goes on', async () => {
    let calls = 0;
    const engine = new FakeEngine({
      llm: async () => {
        if (++calls === 1)
          throw new AiUnavailableError(
            'API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"limit"}}',
          );
      },
    });
    const handle = await engine.start({
      tasks: tasks(2, {}),
      concurrency: 1,
      workdir: t.dir,
      resume: false,
      scenario: scenario(),
    });
    const events = await collect(handle);
    // graph-execution's failure summary is an AI call too: with the provider out, none comes.
    expect(events.some((e) => e.type === 'task_failure')).toBe(false);
    const last = lastOutput(events, '1');
    expect(last).toMatchObject({ kind: 'agent', source: 'Coder' });
    expect(classifyAiFailure(last!.text)).toMatchObject({ unavailable: true, status: 429 });
    expect(states(events, '1')).toEqual(['running', 'not_done']);
    expect(states(events, '2')).toContain('merged');
    expect(finished(events).notDone).toEqual(['1']);
  });

  it('createEngine: a Claude API key run’s tasks call the gateway; a 429 is the task’s last output', async () => {
    const server = createServer((req, res) => {
      req.resume();
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end('{"type":"error","error":{"type":"rate_limit_error","message":"You have reached your usage limit."}}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      const engine = createEngine(
        { ENGINE: 'fake', GX_RUN_TOKEN: 'gxr_token' },
        {
          provider: 'claude',
          strongModel: 's',
          lightModel: 'l',
          accessMode: 'api_key',
          job: 'main',
          gateway: { anthropicBaseUrl: base, openaiBaseUrl: null, gitBaseUrl: base, proxyUrl: base },
        },
      );
      const handle = await engine.start({
        tasks: tasks(1, {}),
        concurrency: 1,
        workdir: t.dir,
        resume: false,
        scenario: scenario(),
      });
      const events = await collect(handle);
      const text = lastOutput(events, '1')!.text;
      expect(text).toContain('API Error: 429');
      expect(text).toContain('rate_limit_error');
      expect(classifyAiFailure(text).unavailable).toBe(true);
      expect(finished(events).notDone).toEqual(['1']);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

describe('FakeEngine review step escalations', () => {
  type Esc = Extract<EngineEvent, { type: 'escalation' }>;
  const cases = [
    { id: 'TP-1', title: 'Pay', steps: ['Pay'], expected: 'Paid', repoDir: null },
    { id: 'TP-2', title: 'Checkout', steps: ['Check out'], expected: 'Ordered', repoDir: null },
  ];
  const startWith = (over: Partial<FakeScenario>) =>
    new FakeEngine().start({
      tasks: tasks(1),
      concurrency: 1,
      workdir: t.dir,
      resume: false,
      scenario: scenario({ testVerdicts: { 'TP-1': 'fail' }, ...over }),
      testCases: cases,
    });
  const nextEscalation = async (handle: EngineHandle, events: EngineEvent[] = []) => {
    await collect(handle, events, (e) => e.type === 'idle');
    const all = events.filter((e): e is Esc => e.type === 'escalation');
    return { esc: all.at(-1)!, events };
  };
  const resolutions = (handle: EngineHandle) =>
    (handle as unknown as { resolutions: unknown[] }).resolutions;

  it('a waived @tester finding ends its case waived with the guidance, and the repo done', async () => {
    const handle = await startWith({
      reviewEscalate: { node: '@tester', findings: ['plan-TP-1'] },
    });
    const { esc, events } = await nextEscalation(handle);
    expect(esc).toMatchObject({
      engineTaskId: '@tester',
      source: 'tester',
      category: 'spec',
      findings: ['plan-TP-1'],
      cases: ['TP-1'],
    });
    expect(esc).not.toHaveProperty('reviewEscalation');
    expect(events.filter((e) => e.type === 'idle')).toHaveLength(1);
    expect(events.some((e) => e.type === 'finished')).toBe(false);
    // The pipeline waits after its reviewers ran.
    const graphs = events.filter((e) => e.type === 'engine_graph');
    const last = graphs.at(-1) as Extract<EngineEvent, { type: 'engine_graph' }>;
    expect(last.graph.nodes.find((n) => n.id === '@tester')?.status).toBe('done');
    expect(last.graph.nodes.find((n) => n.id === '@fixer')?.status).toBe('pending');

    const resolution = {
      kind: 'continue' as const,
      guidance: 'The case contradicts the spec.',
      waive: ['plan-TP-1'],
    };
    await handle.resolve(esc.escalationId, resolution);
    const done = finished(await collect(handle));
    expect(done.testPlan).toEqual([
      { id: 'TP-1', title: 'Pay', repoDir: null, verdict: 'waived', note: 'The case contradicts the spec.' },
      { id: 'TP-2', title: 'Checkout', repoDir: null, verdict: 'pass' },
    ]);
    expect(done).not.toHaveProperty('notDoneRepos');
    expect(resolutions(handle)).toEqual([
      { escalationId: esc.escalationId, engineTaskId: '@tester', resolution },
    ]);
  });

  it('continue without waive keeps the verdicts', async () => {
    const handle = await startWith({
      reviewEscalate: { node: '@tester', findings: ['plan-TP-1'] },
    });
    const { esc } = await nextEscalation(handle);
    await handle.resolve(esc.escalationId, { kind: 'continue', guidance: 'Go on.' });
    const done = finished(await collect(handle));
    expect(done.testPlan?.[0]).toMatchObject({ id: 'TP-1', verdict: 'fail' });
    expect(done.notDoneRepos).toEqual([
      { repoDir: repo, reason: 'Test case TP-1 failed: Pay (The fake tester says fail)' },
    ]);
  });

  it('counts @review escalations 1 then 2, one at a time; stop ends the review with the repo not done', async () => {
    const handle = await startWith({
      testVerdicts: {},
      reviewEscalate: [
        { node: '@review', findings: ['plan-TP-2'] },
        { node: '@review', findings: ['plan-TP-2'], cases: ['TP-2'] },
      ],
    });
    const first = await nextEscalation(handle);
    expect(first.esc).toMatchObject({
      engineTaskId: '@review',
      source: 'review',
      category: 'code',
      reviewEscalation: 1,
      cases: ['TP-2'],
    });
    expect(first.events.filter((e) => e.type === 'escalation')).toHaveLength(1);
    await handle.resolve(first.esc.escalationId, { kind: 'drop', engineTaskIds: [] });
    const second = await nextEscalation(handle);
    expect(second.esc.reviewEscalation).toBe(2);
    await handle.resolve(second.esc.escalationId, { kind: 'stop' });
    const done = finished(await collect(handle));
    // No case fails by the verdicts: the escalation's first case is named.
    expect(done.notDoneRepos).toEqual([
      { repoDir: repo, reason: 'Test case TP-2 failed: Checkout' },
    ]);
    expect(resolutions(handle)).toEqual([
      {
        escalationId: first.esc.escalationId,
        engineTaskId: '@review',
        resolution: { kind: 'drop', engineTaskIds: [] },
      },
      {
        escalationId: second.esc.escalationId,
        engineTaskId: '@review',
        resolution: { kind: 'stop' },
      },
    ]);
  });

  it('a hard stop while one is open finishes the run', async () => {
    const handle = await startWith({
      reviewEscalate: { node: '@review', findings: ['plan-TP-1'] },
    });
    await nextEscalation(handle);
    await handle.hardStop();
    const rest = await collect(handle);
    expect(rest.at(-1)?.type).toBe('finished');
  });
});

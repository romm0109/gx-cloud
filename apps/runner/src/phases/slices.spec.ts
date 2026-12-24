import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  PlannedSlice,
  RunnerEvent,
} from '@graph-execution-cloud/contracts';
import type { PlannedTestCase } from '../agents/types.js';
import {
  fakeEnginePeakAgents,
  resetFakeEnginePeak,
  TASKS_DIR,
} from '../engine/fake-engine.js';
import { AsyncQueue } from '../engine/queue.js';
import type { EngineEvent, EngineHandle } from '../engine/types.js';
import { repoDir } from '../repos.js';
import {
  repoConfig,
  sh,
  tempDir,
  testContext,
  writeFiles,
} from '../test/helpers.js';
import { runPhase } from './run.js';
import {
  ancestorsOf,
  descendantsOf,
  planStarts,
  readySlices,
  sliceCases,
  sliceDir,
  SliceScheduler,
  sliceRepoDir,
} from './slices.js';

const slice = (
  seq: number,
  parentSeq: number | null,
  repos = ['r1'],
): PlannedSlice => ({
  seq,
  title: `Slice ${seq}`,
  summary: `What slice ${seq} builds works.`,
  parentSeq,
  repos,
});

/** 1 and 2 are roots, 3 builds on 1, 4 on 3. */
const FOREST = [slice(1, null), slice(2, null), slice(3, 1), slice(4, 3)];

describe('slice forest helpers', () => {
  it('finds ancestors (nearest first) and descendants', () => {
    expect(ancestorsOf(FOREST, 4)).toEqual([3, 1]);
    expect(ancestorsOf(FOREST, 2)).toEqual([]);
    expect(descendantsOf(FOREST, 1)).toEqual([3, 4]);
    expect(descendantsOf(FOREST, 2)).toEqual([]);
  });

  it('a slice is ready when pending with no parent or a passed parent, in seq order', () => {
    const ready = (states: [number, string][]) =>
      readySlices(FOREST, new Map(states as never)).map((s) => s.seq);
    expect(ready([])).toEqual([1, 2]);
    expect(ready([[1, 'running']])).toEqual([2]);
    expect(ready([[1, 'testing'], [2, 'running']])).toEqual([]);
    expect(ready([[1, 'passed'], [2, 'running']])).toEqual([3]);
    expect(ready([[1, 'failed'], [2, 'passed']])).toEqual([]);
    expect(ready([[1, 'passed'], [2, 'passed'], [3, 'passed']])).toEqual([4]);
  });

  it('splits 3 agents across 2 ready roots: each ≥ 1, at most 3 in all', () => {
    const starts = planStarts(
      [
        { seq: 1, repos: ['r1'] },
        { seq: 2, repos: ['r1'] },
      ],
      3,
      false,
    );
    expect(starts.map((s) => s.seq)).toEqual([1, 2]);
    const shares = starts.flatMap((s) => [...s.shares.values()]);
    expect(shares.every((n) => n >= 1)).toBe(true);
    expect(shares.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(3);
    expect(shares).toEqual([2, 1]);
  });

  it('starts slice repos in seq order while agents are free; the rest wait', () => {
    const ready = [
      { seq: 2, repos: ['r1'] },
      { seq: 1, repos: ['r1', 'r2'] },
      { seq: 3, repos: ['r1'] },
    ];
    const starts = planStarts(ready, 3, false);
    expect(starts.map((s) => [s.seq, Object.fromEntries(s.shares)])).toEqual([
      [1, { r1: 1, r2: 1 }],
      [2, { r1: 1 }],
    ]);
    // Only one agent free while others run: the first ready slice takes it.
    expect(planStarts(ready, 1, true).map((s) => s.seq)).toEqual([]);
    expect(planStarts([{ seq: 3, repos: ['r1'] }], 1, true)).toEqual([
      { seq: 3, shares: new Map([['r1', 1]]) },
    ]);
    // No agent free: nothing starts.
    expect(planStarts(ready, 0, true)).toEqual([]);
    // Nothing runs and a slice has more repos than agents: it starts anyway, 1 agent per repo.
    expect(
      planStarts([{ seq: 1, repos: ['a', 'b', 'c'] }], 2, false).map((s) =>
        Object.fromEntries(s.shares),
      ),
    ).toEqual([{ a: 1, b: 1, c: 1 }]);
  });

  it('gives a slice its own cases and its ancestors’ for its repos, with joint ones', () => {
    const c = (id: string, s: number, runRepoId: string | null = 'r1'): PlannedTestCase => ({
      id,
      title: id,
      steps: ['x'],
      expected: 'y',
      runRepoId,
      slice: s,
    });
    const forest = [slice(1, null, ['r1', 'r2']), slice(2, null), slice(3, 1, ['r1'])];
    const cases = [c('TP-1', 1), c('TP-2', 1, 'r2'), c('TP-3', 2), c('TP-4', 3), c('TP-5', 1, null)];
    expect(sliceCases(cases, forest, 3).map((x) => x.id)).toEqual(['TP-1', 'TP-4', 'TP-5']);
    expect(sliceCases(cases, forest, 2).map((x) => x.id)).toEqual(['TP-3']);
  });
});

/** A scripted engine run per slice: the test pushes its events. */
function scripted() {
  const runs = new Map<number, { queue: AsyncQueue<EngineEvent>; handle: EngineHandle; shares: Map<string, number> }>();
  const launch = vi.fn(async (s: PlannedSlice, shares: Map<string, number>) => {
    const queue = new AsyncQueue<EngineEvent>();
    const handle: EngineHandle = {
      events: queue,
      resolve: vi.fn(async () => {}),
      hardStop: vi.fn(async () => {}),
      snapshotDir: () => '/w',
    };
    runs.set(s.seq, { queue, handle, shares });
    return handle;
  });
  return { runs, launch };
}

const until = async (fn: () => boolean) => {
  for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
  expect(fn()).toBe(true);
};

describe('SliceScheduler', () => {
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  });
  afterEach(() => vi.restoreAllMocks());
  const tasksOf = () =>
    new Map(
      [
        ['1', 1],
        ['2', 2],
        ['3', 3],
        ['4', 4],
      ].map(([id, s]) => [String(id), { state: 'not_started' as const, sliceSeq: Number(s) } as { state: never; sliceSeq: number }]),
    );

  function make(records?: Map<number, never>) {
    const s = scripted();
    const tasks = tasksOf();
    const scheduler = new SliceScheduler({
      slices: FOREST,
      agentsAtOnce: 3,
      tasks,
      cases: [],
      launch: s.launch,
      runRepoOf: () => 'r1',
      dirOf: (seq, id) => `/w/${seq ?? 'main'}/${id}`,
      workdir: '/w',
      ...(records ? { records } : {}),
    });
    const events: EngineEvent[] = [];
    const drained = (async () => {
      for await (const e of scheduler.events) events.push(e);
    })();
    return { ...s, scheduler, tasks, events, drained };
  }
  const merge = (q: AsyncQueue<EngineEvent>, id: string) =>
    q.push({ type: 'task_state', engineTaskId: id, state: 'merged' });

  it('starts the roots together, a child after its parent passed, and frees the parent’s agents', async () => {
    const t = make();
    t.scheduler.begin();
    await until(() => t.runs.size === 2);
    expect([...t.runs.keys()]).toEqual([1, 2]);
    expect([...t.scheduler.liveAgents().values()].reduce((a, b) => a + b, 0)).toBe(3);
    merge(t.runs.get(1)!.queue, '1');
    t.runs.get(1)!.queue.push({ type: 'finished', notDone: [] });
    await until(() => t.runs.has(3));
    // Slice 1's two agents went to slice 3; slice 2 keeps its one.
    expect(Object.fromEntries(t.scheduler.liveAgents())).toEqual({ 2: 1, 3: 2 });
    const states = t.events.filter((e) => e.type === 'slice_state').map((e) => `${e.sliceSeq}:${e.record.state}`);
    expect(states).toEqual(['1:running', '2:running', '1:testing', '1:passed', '3:running']);
    for (const seq of [2, 3]) {
      merge(t.runs.get(seq)!.queue, String(seq));
      t.runs.get(seq)!.queue.push({ type: 'finished', notDone: [] });
    }
    await until(() => t.runs.has(4));
    merge(t.runs.get(4)!.queue, '4');
    t.runs.get(4)!.queue.push({ type: 'finished', notDone: [] });
    await t.drained;
    const finished = t.events.at(-1)!;
    expect(finished).toEqual({ type: 'finished', notDone: [] });
    expect(t.scheduler.states()).toEqual(new Map([[1, 'passed'], [2, 'passed'], [3, 'passed'], [4, 'passed']]));
  });

  it('a failing case fails the slice and skips every descendant; the others go on', async () => {
    const t = make();
    t.scheduler.begin();
    await until(() => t.runs.size === 2);
    merge(t.runs.get(1)!.queue, '1');
    t.runs.get(1)!.queue.push({
      type: 'finished',
      notDone: [],
      testPlan: [{ id: 'TP-1', title: 'Cart works', repoDir: '/w/1/r1', verdict: 'fail', note: 'no cart' }],
      notDoneRepos: [{ repoDir: '/w/1/r1', reason: 'Test case TP-1 failed: Cart works (no cart)' }],
    });
    merge(t.runs.get(2)!.queue, '2');
    t.runs.get(2)!.queue.push({ type: 'finished', notDone: [] });
    // Nothing can run and slice 1 failed: the scheduler finishes.
    await t.drained;
    const slices = t.events.filter((e) => e.type === 'slice_state');
    const of = (seq: number) => slices.filter((e) => e.sliceSeq === seq).map((e) => [e.record.state, e.record.reason]);
    expect(of(1)).toEqual([
      ['running', undefined],
      ['testing', undefined],
      ['failed', 'Test case TP-1 failed: Cart works (no cart)'],
    ]);
    expect(of(2)).toEqual([
      ['running', undefined],
      ['testing', undefined],
      ['passed', undefined],
    ]);
    expect(of(3)).toEqual([['skipped', "Slice 1 didn't finish."]]);
    expect(of(4)).toEqual([['skipped', "Slice 1 didn't finish."]]);
    expect(t.runs.has(3)).toBe(false);
    // The skipped slices' tasks are not done.
    expect(t.events.filter((e) => e.type === 'task_state' && e.state === 'not_done').map((e) => (e as { engineTaskId: string }).engineTaskId)).toEqual(['3', '4']);
    const finished = t.events.at(-1) as Extract<EngineEvent, { type: 'finished' }>;
    expect(finished.notDone).toEqual(['3', '4']);
    expect(finished.notDoneRepos).toEqual([{ repoDir: '/w/main/r1', reason: 'Test case TP-1 failed: Cart works (no cart)' }]);
  });

  it('a passed slice is made ready (slice_ready) before its passed state, and its child starts after', async () => {
    const s = scripted();
    const order: string[] = [];
    const ready = vi.fn(async (slice: PlannedSlice) => {
      order.push(`ready:${slice.seq}`);
      return [
        { sliceSeq: slice.seq, runRepoId: 'r1', bundleKey: `k${slice.seq}`, setupFileAdded: false },
      ];
    });
    const scheduler = new SliceScheduler({
      slices: FOREST,
      agentsAtOnce: 3,
      tasks: tasksOf(),
      cases: [],
      launch: vi.fn(async (slice: PlannedSlice, shares: Map<string, number>) => {
        order.push(`launch:${slice.seq}`);
        return s.launch(slice, shares);
      }),
      runRepoOf: () => 'r1',
      dirOf: (seq, id) => `/w/${seq ?? 'main'}/${id}`,
      workdir: '/w',
      ready,
    });
    const events: EngineEvent[] = [];
    void (async () => {
      for await (const e of scheduler.events) events.push(e);
    })();
    scheduler.begin();
    await until(() => s.runs.size === 2);
    merge(s.runs.get(1)!.queue, '1');
    s.runs.get(1)!.queue.push({ type: 'finished', notDone: [] });
    await until(() => s.runs.has(3));
    const i = (pred: (e: EngineEvent) => boolean) => events.findIndex(pred);
    const readyAt = i((e) => e.type === 'slice_ready' && e.sliceSeq === 1);
    const passedAt = i((e) => e.type === 'slice_state' && e.sliceSeq === 1 && e.record.state === 'passed');
    expect(readyAt).toBeGreaterThanOrEqual(0);
    expect(readyAt).toBeLessThan(passedAt);
    expect(events[readyAt]).toMatchObject({ repos: [{ sliceSeq: 1, bundleKey: 'k1' }] });
    expect(events[passedAt]).toMatchObject({ record: { state: 'passed', ready: true } });
    expect(order.indexOf('ready:1')).toBeLessThan(order.indexOf('launch:3'));
    await scheduler.hardStop();
  });

  it('a passed slice whose branches can’t be bundled ends the run with an OursError, never swallowed', async () => {
    const s = scripted();
    const scheduler = new SliceScheduler({
      slices: FOREST,
      agentsAtOnce: 3,
      tasks: tasksOf(),
      cases: [],
      launch: s.launch,
      runRepoOf: () => 'r1',
      dirOf: (seq, id) => `/w/${seq ?? 'main'}/${id}`,
      workdir: '/w',
      ready: async (slice) => {
        if (slice.seq === 1) throw new Error('disk full');
        return [];
      },
    });
    const drained = (async () => {
      for await (const _ of scheduler.events) void _;
    })();
    scheduler.begin();
    await until(() => s.runs.size === 2);
    for (const seq of [1, 2]) {
      merge(s.runs.get(seq)!.queue, String(seq));
      s.runs.get(seq)!.queue.push({ type: 'finished', notDone: [] });
    }
    await expect(drained).rejects.toMatchObject({
      name: 'OursError',
      kind: 'ours',
      message: expect.stringContaining('disk full'),
    });
  });

  it('a launch that throws ends the run with an OursError', async () => {
    const scheduler = new SliceScheduler({
      slices: FOREST,
      agentsAtOnce: 3,
      tasks: tasksOf(),
      cases: [],
      launch: async () => {
        throw new Error('no worktree');
      },
      runRepoOf: () => 'r1',
      dirOf: (seq, id) => `/w/${seq ?? 'main'}/${id}`,
      workdir: '/w',
    });
    const drained = (async () => {
      for await (const _ of scheduler.events) void _;
    })();
    scheduler.begin();
    await expect(drained).rejects.toMatchObject({ kind: 'ours' });
  });

  it('after a recovery, ended slices don’t run again and a running one resumes', async () => {
    const t = make(
      new Map([
        [1, { state: 'passed' }],
        [2, { state: 'passed' }],
        [3, { state: 'running' }],
      ]) as never,
    );
    t.tasks.get('1')!.state = 'merged' as never;
    t.tasks.get('2')!.state = 'merged' as never;
    t.scheduler.begin();
    await until(() => t.runs.size === 1);
    expect([...t.runs.keys()]).toEqual([3]);
    // Alone, it gets every agent.
    expect(Object.fromEntries(t.runs.get(3)!.shares)).toEqual({ r1: 3 });
  });

  it('finishes without a hold when nothing can run and a slice failed', async () => {
    const t = make();
    t.scheduler.begin();
    await until(() => t.runs.size === 2);
    t.runs.get(1)!.queue.push({ type: 'task_state', engineTaskId: '1', state: 'not_done' });
    t.runs.get(1)!.queue.push({ type: 'finished', notDone: ['1'] });
    merge(t.runs.get(2)!.queue, '2');
    t.runs.get(2)!.queue.push({ type: 'finished', notDone: [] });
    await t.drained;
    expect(t.events.filter((e) => e.type === 'finished')).toHaveLength(1);
    expect(t.events.at(-1)).toMatchObject({ type: 'finished', notDone: ['1', '3', '4'] });
    expect(t.events.some((e) => (e.type as string) === 'retry_hold')).toBe(false);
  });

  it('a hard stop (a cancel) never passes a slice, even when its aborted engine run reports nothing failed', async () => {
    const t = make();
    t.scheduler.begin();
    await until(() => t.runs.size === 2);
    // Slice 1's tasks are merged and its live test is running when the cancel comes.
    merge(t.runs.get(1)!.queue, '1');
    await until(() => t.events.some((e) => e.type === 'slice_state' && e.sliceSeq === 1 && e.record.state === 'testing'));
    await t.scheduler.hardStop();
    expect(t.runs.get(1)!.handle.hardStop).toHaveBeenCalled();
    // The aborted engine runs still send `finished`: one case passed, the rest blocked.
    t.runs.get(1)!.queue.push({
      type: 'finished',
      notDone: [],
      testPlan: [
        { id: 'TP-1', title: 'Buttons show', repoDir: '/w/1/r1', verdict: 'pass' },
        { id: 'TP-2', title: 'Sign up works', repoDir: '/w/1/r1', verdict: 'blocked' },
      ],
    });
    t.runs.get(2)!.queue.push({ type: 'finished', notDone: [] });
    await t.drained;
    expect(t.events.some((e) => e.type === 'slice_ready')).toBe(false);
    expect(t.events.some((e) => e.type === 'slice_state' && e.record.state === 'passed')).toBe(false);
    expect(t.scheduler.states().get(1)).toBe('testing');
    expect(t.events.at(-1)).toMatchObject({ type: 'finished' });
  });

  it('tags engine graphs with their slice and routes resolutions to the slice’s engine run', async () => {
    const t = make();
    t.scheduler.begin();
    await until(() => t.runs.size === 2);
    t.runs.get(2)!.queue.push({ type: 'engine_graph', runRepoId: 'r1', graph: { nodes: [], edges: [] } });
    t.runs.get(2)!.queue.push({ type: 'escalation', escalationId: 'e-1', engineTaskId: '2', category: 'spec', source: 'agent', findings: [], cases: [], reason: 'r', evidence: [] });
    await until(() => t.events.some((e) => e.type === 'escalation'));
    expect(t.events.find((e) => e.type === 'engine_graph')).toMatchObject({ sliceSeq: 2 });
    await t.scheduler.resolve('e-1', { kind: 'continue', guidance: 'go' });
    expect(t.runs.get(2)!.handle.resolve).toHaveBeenCalledWith('e-1', { kind: 'continue', guidance: 'go' });
    expect(t.runs.get(1)!.handle.resolve).not.toHaveBeenCalled();
    // Idle only once every live engine run is.
    t.runs.get(2)!.queue.push({ type: 'idle' });
    await new Promise((r) => setTimeout(r, 20));
    expect(t.events.some((e) => e.type === 'idle')).toBe(false);
    t.runs.get(1)!.queue.push({ type: 'idle' });
    await until(() => t.events.some((e) => e.type === 'idle'));
    await t.scheduler.hardStop();
    expect(t.runs.get(1)!.handle.hardStop).toHaveBeenCalled();
  });
});

describe('runPhase on a sliced run (fake engine)', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
    resetFakeEnginePeak();
  });
  afterEach(() => {
    t.cleanup();
    vi.restoreAllMocks();
  });

  async function slicedContext(scenario: Record<string, unknown> = {}) {
    const repo = repoConfig({ headBranch: 'gx/run_test' });
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repo],
      scenario: { taskSeconds: 0.3, ...scenario },
      agentsAtOnce: 3,
    });
    const dir = repoDir(ctx, repo.fullName);
    await sh(['init', '--quiet', '-b', repo.headBranch, dir]);
    writeFiles(dir, { 'README.md': '# api\n' });
    await sh(['add', '-A'], dir);
    await sh(['commit', '--quiet', '-m', 'Initial commit'], dir);
    ctx.config.repos[0]!.baseSha = await sh(['rev-parse', 'HEAD'], dir);
    ctx.state.slices = [
      slice(1, null, [repo.runRepoId]),
      slice(2, null, [repo.runRepoId]),
      slice(3, 1, [repo.runRepoId]),
    ];
    for (const [id, s, deps] of [
      ['1', 1, []],
      ['2', 1, ['1']],
      ['3', 2, []],
      ['4', 2, ['3']],
      ['5', 3, []],
      ['6', 3, ['5']],
    ] as const)
      ctx.state.tasks.set(id, {
        engineTaskId: id,
        runRepoId: repo.runRepoId,
        title: `Task ${id}`,
        spec: `Spec ${id}`,
        dependsOn: [...deps],
        sliceSeq: s,
        state: 'not_started',
      });
    ctx.state.testCases = [1, 2, 3].map((s) => ({
      id: `TP-${s}`,
      title: `Slice ${s} works`,
      steps: ['Check it'],
      expected: 'It works',
      runRepoId: repo.runRepoId,
      slice: s,
    }));
    return { ctx, events, dir, repo };
  }

  const sliceEvents = (events: RunnerEvent[]) =>
    events
      .map((e, i) => ({ e, i }))
      .filter((x): x is { e: Extract<RunnerEvent, { type: 'slice_state' }>; i: number } => x.e.type === 'slice_state');

  it('builds the forest: roots overlap, the child stacks on its parent, agents stay within the plan', async () => {
    const { ctx, events, dir, repo } = await slicedContext();
    await runPhase(ctx);
    const ss = sliceEvents(events);
    const at = (seq: number, state: string) => ss.find((x) => x.e.sliceSeq === seq && x.e.state === state)!.i;
    // Slices 1 and 2 run at the same time; slice 3 starts after slice 1 passed.
    expect(at(2, 'running')).toBeLessThan(at(1, 'passed'));
    expect(at(1, 'running')).toBeLessThan(at(2, 'passed'));
    expect(at(3, 'running')).toBeGreaterThan(at(1, 'passed'));
    expect(ss.filter((x) => x.e.state === 'passed').map((x) => x.e.sliceSeq).sort()).toEqual([1, 2, 3]);
    expect(fakeEnginePeakAgents()).toBeGreaterThanOrEqual(2);
    expect(fakeEnginePeakAgents()).toBeLessThanOrEqual(3);
    // Slice 3's branch has slice 1's commits, not slice 2's.
    const log3 = await sh(['log', '--format=%s', `${repo.headBranch}-s3`], dir);
    expect(log3.split('\n')).toEqual(['Task 6', 'Task 5', 'Task 2', 'Task 1', 'Initial commit']);
    // Its test plan has its own case and slice 1's.
    const plan = JSON.parse(
      readFileSync(join(sliceDir(ctx, 3), TASKS_DIR, 'api', 'test-plan.json'), 'utf8'),
    ) as { cases: { id: string; slice: number }[] };
    expect(plan.cases.map((c) => [c.id, c.slice])).toEqual([
      ['TP-1', 1],
      ['TP-3', 3],
    ]);
    expect(sliceRepoDir(ctx, 3, repo.fullName)).toBe(join(t.dir, 'slices', 's3', 'repos', 'acme', 'api'));
    // Graphs carry their slice; every task merged; the test plan holds each case once.
    const graphs = events.filter((e) => e.type === 'engine_graph');
    expect(new Set(graphs.map((g) => g.sliceSeq))).toEqual(new Set([1, 2, 3]));
    expect(ctx.state.notDone).toEqual([]);
    expect(ctx.state.testPlan?.cases.map((c) => [c.id, c.verdict, c.slice])).toEqual([
      ['TP-1', 'pass', 1],
      ['TP-2', 'pass', 2],
      ['TP-3', 'pass', 3],
    ]);
    expect(ctx.state.sliceStates?.['1']?.heads?.[repo.runRepoId]).toBe(
      await sh(['rev-parse', `${repo.headBranch}-s1`], dir),
    );
  });

  it('records no demo while it builds: a passed slice’s demo is a demo sandbox’s job (R13)', async () => {
    const { ctx, events } = await slicedContext({
      taskSeconds: 1,
      demo: {},
      testVerdicts: { 'TP-2': 'fail' },
    });
    await runPhase(ctx);
    expect(events.some((e) => e.type === 'slice_state' && e.state === 'passed')).toBe(true);
    expect(events.filter((e) => e.type === 'demo_finished')).toEqual([]);
  });

  it('sends each passed slice’s bundle (slice_ready) before its passed state; the child builds on the finished branch', async () => {
    const { ctx, events, dir, repo } = await slicedContext();
    // The setup agent made the setup: a root slice gets the setup file when it passes.
    ctx.state.setups.set(repo.runRepoId, {
      spec: { runtime: {}, install: [], build: [], lint: [], test: [], env: {}, secrets: [] },
      baselineFailures: [],
      source: 'agent',
    });
    await runPhase(ctx);
    const idx = (pred: (e: RunnerEvent) => boolean) => events.findIndex(pred);
    for (const seq of [1, 2, 3]) {
      const ready = idx((e) => e.type === 'slice_ready' && e.sliceSeq === seq);
      const passed = idx((e) => e.type === 'slice_state' && e.sliceSeq === seq && e.state === 'passed');
      expect(ready).toBeGreaterThanOrEqual(0);
      expect(ready).toBeLessThan(passed);
      expect(ctx.state.sliceStates?.[seq]?.ready).toBe(true);
    }
    const ready1 = events.find(
      (e): e is Extract<RunnerEvent, { type: 'slice_ready' }> => e.type === 'slice_ready' && e.sliceSeq === 1,
    )!;
    expect(ready1.repos).toMatchObject([
      { sliceSeq: 1, runRepoId: repo.runRepoId, bundleKey: expect.any(String), setupFileAdded: true },
    ]);
    const ready3 = events.find(
      (e): e is Extract<RunnerEvent, { type: 'slice_ready' }> => e.type === 'slice_ready' && e.sliceSeq === 3,
    )!;
    // A child stacks on its parent: no setup file of its own.
    expect(ready3.repos[0]).toMatchObject({ setupFileAdded: false });
    // Slice 3 started from slice 1's finished branch (with the setup file).
    const log3 = await sh(['log', '--format=%s', `${repo.headBranch}-s3`], dir);
    expect(log3.split('\n')).toContain('Add gx setup file');
    expect(idx((e) => e.type === 'slice_state' && e.sliceSeq === 3 && e.state === 'running')).toBeGreaterThan(
      idx((e) => e.type === 'slice_ready' && e.sliceSeq === 1),
    );
  });

  it('a failing case fails its slice and skips its child; the other root passes', async () => {
    const { ctx, events } = await slicedContext({ testVerdicts: { 'TP-1': 'fail' } });
    await runPhase(ctx);
    expect(events.some((e) => (e.type as string) === 'retry_hold')).toBe(false);
    const final = new Map(sliceEvents(events).map((x) => [x.e.sliceSeq, x.e]));
    expect(final.get(1)).toMatchObject({ state: 'failed' });
    expect(final.get(2)).toMatchObject({ state: 'passed' });
    expect(final.get(3)).toEqual({ type: 'slice_state', sliceSeq: 3, state: 'skipped', reason: "Slice 1 didn't finish." });
    expect(ctx.state.notDone.sort()).toEqual(['5', '6']);
    expect(ctx.state.notDoneRepos?.[0]?.reason).toMatch(/TP-1/);
  });
});

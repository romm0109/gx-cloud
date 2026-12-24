import type { RunnerCommand, RunnerEvent } from '@graph-execution-cloud/contracts';
import { resetFakeEnginePeak } from '../engine/fake-engine.js';
import { repoDir } from '../repos.js';
import { repoConfig, sh, tempDir, testContext, writeFiles } from '../test/helpers.js';
import { COMMAND_HANDLERS, handleCommand } from '../commands/index.js';
import { mainJobPhase, runPhases } from './index.js';
import { buildSlice, handleMainStep, mainSteps, recordDemo } from './main-slices.js';

const EMPTY_SETUP = {
  runtime: {},
  install: [],
  build: [],
  lint: [],
  test: [],
  env: {},
  secrets: [],
};

const of = <T extends RunnerEvent['type']>(events: RunnerEvent[], type: T) =>
  events.filter((e): e is Extract<RunnerEvent, { type: T }> => e.type === type);

const step = (type: 'build_slice' | 'record_demo', sliceSeq: number, id = `${type}-${sliceSeq}`) =>
  ({ id, type, payload: { sliceSeq } }) as Extract<RunnerCommand, { type: typeof type }>;

describe('a Codex subscription run’s main sandbox builds what the server sends (R4, fake engine)', () => {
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

  /** A planned main sandbox: one repo at the run's base, slice 1 and slice 2 stacked on it. */
  async function mainContext() {
    const repo = repoConfig({ headBranch: 'gx/run_test', savedSetup: EMPTY_SETUP });
    const { ctx, events } = testContext({
      workdir: t.dir,
      repos: [repo],
      scenario: { taskSeconds: 0.1, demo: { api: true } },
      agentsAtOnce: 2,
    });
    ctx.config = { ...ctx.config, provider: 'codex', accessMode: 'subscription', job: 'main' };
    const dir = repoDir(ctx, repo.fullName);
    await sh(['init', '--quiet', '-b', 'main', dir]);
    writeFiles(dir, { 'README.md': '# api\n' });
    await sh(['add', '-A'], dir);
    await sh(['commit', '--quiet', '-m', 'Initial commit'], dir);
    ctx.config.repos[0]!.baseSha = await sh(['rev-parse', 'HEAD'], dir);
    ctx.state.setups.set(repo.runRepoId, { spec: EMPTY_SETUP, baselineFailures: [] });
    ctx.state.slices = [
      { seq: 1, title: 'Cart', summary: 'The cart works.', parentSeq: null, repos: [repo.runRepoId] },
      { seq: 2, title: 'Checkout', summary: 'Checkout works.', parentSeq: 1, repos: [repo.runRepoId] },
    ];
    for (const [id, seq] of [
      ['1', 1],
      ['2', 2],
    ] as const)
      ctx.state.tasks.set(id, {
        engineTaskId: id,
        runRepoId: repo.runRepoId,
        title: `Task ${id}`,
        spec: `Spec ${id}`,
        dependsOn: [],
        sliceSeq: seq,
        state: 'not_started',
      });
    ctx.state.phase = 'running';
    return { ctx, events, dir, repo };
  }

  it('builds only the slice it is told to, on its parent’s branch, and reports slice_finished', async () => {
    const { ctx, events, dir, repo } = await mainContext();
    await buildSlice(ctx, 1);
    // Only slice 1 ran: slice 2's task never started.
    expect(of(events, 'slice_state').map((e) => [e.sliceSeq, e.state])).toEqual([
      [1, 'running'],
      [1, 'testing'],
      [1, 'passed'],
    ]);
    expect(of(events, 'task_state').every((e) => e.engineTaskId === '1')).toBe(true);
    expect(of(events, 'slice_finished')).toMatchObject([
      { sliceSeq: 1, state: 'passed', repos: [{ runRepoId: repo.runRepoId, bundleKey: expect.any(String) }] },
    ]);
    expect(of(events, 'slice_ready').map((e) => e.sliceSeq)).toEqual([1]);
    // A checkpoint after the slice.
    expect(of(events, 'checkpoint_saved').length).toBeGreaterThan(0);
    expect(ctx.engine).toBeUndefined();

    events.length = 0;
    await buildSlice(ctx, 2);
    expect(of(events, 'slice_finished')).toMatchObject([{ sliceSeq: 2, state: 'passed' }]);
    expect(of(events, 'task_state').every((e) => e.engineTaskId === '2')).toBe(true);
    // Slice 2 stacks on slice 1's branch.
    await sh(
      ['merge-base', '--is-ancestor', `${repo.headBranch}-s1`, `${repo.headBranch}-s2`],
      dir,
    );
  });

  it('records the demo of the slice it is told to and reports demo_finished', async () => {
    const { ctx, events } = await mainContext();
    await buildSlice(ctx, 1);
    events.length = 0;
    await recordDemo(ctx, 1);
    expect(of(events, 'demo_finished')).toEqual([
      {
        type: 'demo_finished',
        sliceSeq: 1,
        demo: { status: 'recorded', reason: null, detail: null, manifestKey: expect.any(String) },
        repos: [],
      },
    ]);
  });

  it('a step waits for planning to be over; a second one meanwhile is refused (ours), the same one again ignored', async () => {
    const { ctx, events } = await mainContext();
    // Slice 9 doesn't exist: the step fails, but only once it may start.
    await handleMainStep(ctx, step('record_demo', 9));
    await handleMainStep(ctx, step('record_demo', 9));
    await expect(handleMainStep(ctx, step('build_slice', 1))).rejects.toThrow(
      /build_slice for slice 1 came while record_demo for slice 9 runs/,
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(of(events, 'error')).toEqual([]);
    mainSteps(ctx).open();
    await mainSteps(ctx).running;
    expect(of(events, 'error')).toMatchObject([
      { kind: 'ours', step: 'record_demo:9', cause: expect.stringContaining('no slice 9') },
    ]);
    expect(mainSteps(ctx).current).toBeNull();
  });

  it('the command loop acks build_slice at once: the build goes on in the background', async () => {
    const { ctx, events } = await mainContext();
    const acked: string[] = [];
    ctx.api.ack = async (id: string) => void acked.push(id);
    expect(COMMAND_HANDLERS.build_slice).toBeDefined();
    mainSteps(ctx).open();
    await handleCommand(ctx, step('build_slice', 1, 'c1'));
    expect(acked).toEqual(['c1']);
    expect(of(events, 'slice_finished')).toEqual([]);
    await mainSteps(ctx).running;
    expect(of(events, 'slice_finished')).toMatchObject([{ sliceSeq: 1, state: 'passed' }]);
  });

  it('mainJobPhase: job_finished, then serves the steps until shutdown, never building on its own', async () => {
    const { ctx, events } = await mainContext();
    const ran: string[] = [];
    let done = false;
    const phases = runPhases(ctx, [mainJobPhase, async () => void ran.push('run')]).then(
      () => (done = true),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(of(events, 'job_finished')).toHaveLength(1);
    expect(done).toBe(false);
    expect(of(events, 'slice_state')).toEqual([]);
    mainSteps(ctx).stop();
    await phases;
    expect(ran).toEqual([]);
    expect(ctx.state.jobDone).toBe(true);
  });
});

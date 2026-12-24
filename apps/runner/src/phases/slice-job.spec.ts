import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type {
  RunnerEvent,
  SliceJobConfig,
} from '@graph-execution-cloud/contracts';
import { resetFakeEnginePeak } from '../engine/fake-engine.js';
import { repoDir } from '../repos.js';
import { repoConfig, sh, tempDir, testContext, writeFiles } from '../test/helpers.js';
import { PHASES, runPhases } from './index.js';
import {
  sliceBasePhase,
  sliceFinishPhase,
  sliceInitPhase,
  sliceRestorePhase,
  sliceSetupPhase,
} from './slice-job.js';
import { bundlePath } from '../checkpoint.js';
import { runPhase } from './run.js';

const EMPTY_SETUP = {
  runtime: {},
  install: [],
  build: [],
  lint: [],
  test: [],
  env: {},
  secrets: [],
};

describe('a slice sandbox’s job (R4, fake engine)', () => {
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

  /**
   * A run repo with one commit (the run's base), plus the parent slice 1's code bundle (one more
   * commit on `gx/run_test-s1`), as the server would hand it over; the sandbox is for slice 2.
   */
  async function sliceContext(scenario: Record<string, unknown> = {}) {
    const repo = repoConfig({ headBranch: 'gx/run_test', savedSetup: EMPTY_SETUP });
    const { ctx, events, uploads } = testContext({
      workdir: t.dir,
      repos: [repo],
      scenario: { taskSeconds: 0.2, ...scenario },
      agentsAtOnce: 2,
    });
    const dir = repoDir(ctx, repo.fullName);
    await sh(['init', '--quiet', '-b', repo.headBranch, dir]);
    writeFiles(dir, { 'README.md': '# api\n' });
    await sh(['add', '-A'], dir);
    await sh(['commit', '--quiet', '-m', 'Initial commit'], dir);
    const base = await sh(['rev-parse', 'HEAD'], dir);
    ctx.config.repos[0]!.baseSha = base;

    // The parent's bundle comes from another clone, so the sandbox's repo has none of it yet.
    const other = join(t.dir, 'parent');
    await sh(['clone', '--quiet', dir, other]);
    await sh(['checkout', '--quiet', '-b', `${repo.headBranch}-s1`], other);
    writeFiles(other, { 'parent.txt': 'from slice 1\n' });
    await sh(['add', '-A'], other);
    await sh(['commit', '--quiet', '-m', 'Slice 1 work'], other);
    const bundle = join(t.dir, 'parent.bundle');
    await sh(['bundle', 'create', '--quiet', bundle, `^${base}`, `${repo.headBranch}-s1`], other);
    (ctx.api as unknown as { downloadToFile: unknown }).downloadToFile = async (
      url: string,
      file: string,
    ) => {
      copyFileSync(url, file);
      return { bytes: null };
    };

    const slice: SliceJobConfig = {
      seq: 2,
      title: 'Slice 2',
      summary: 'What slice 2 builds works.',
      parentSeq: 1,
      repos: [repo.runRepoId],
      ancestors: [
        { seq: 1, title: 'Slice 1', summary: 'one', parentSeq: null, repos: [repo.runRepoId] },
      ],
      tasks: [
        {
          engineTaskId: '3',
          runRepoId: repo.runRepoId,
          title: 'Task 3',
          spec: 'Spec 3',
          dependsOn: [],
          sliceSeq: 2,
        },
      ],
      testCases: [
        {
          id: 'TP-2',
          title: 'Slice 2 works',
          steps: ['Check it'],
          expected: 'It works',
          runRepoId: repo.runRepoId,
          slice: 2,
        },
      ],
      bases: [{ runRepoId: repo.runRepoId, sliceSeq: 1, url: bundle }],
    };
    ctx.config = { ...ctx.config, job: 'slice', slice };
    return { ctx, events, uploads, dir, repo };
  }

  const jobPhases = [
    sliceInitPhase,
    sliceBasePhase,
    sliceSetupPhase,
    runPhase,
    sliceFinishPhase,
  ];
  const of = <T extends RunnerEvent['type']>(events: RunnerEvent[], type: T) =>
    events.filter((e): e is Extract<RunnerEvent, { type: T }> => e.type === type);

  it('applies the parent’s bundle, builds the slice, uploads its bundle and reports slice_finished', async () => {
    const { ctx, events, uploads, dir, repo } = await sliceContext();
    await runPhases(ctx, jobPhases);

    // Only the slice's own tasks ran, on top of the parent's code.
    const log = await sh(['log', '--format=%s', `${repo.headBranch}-s2`], dir);
    expect(log.split('\n')).toEqual(['Task 3', 'Slice 1 work', 'Initial commit']);
    expect(of(events, 'task_state').every((e) => e.engineTaskId === '3')).toBe(true);
    expect(ctx.state.tasks.get('3')?.state).toBe('merged');

    // The slice's code bundle was uploaded, `slice_ready` came before the end.
    expect(uploads.filter((u) => u.input.kind === 'slice_bundle')).toHaveLength(1);
    const types = events.map((e) => e.type);
    expect(types.indexOf('slice_ready')).toBeGreaterThan(-1);
    expect(types.indexOf('slice_ready')).toBeLessThan(types.indexOf('slice_finished'));
    expect(types.at(-1)).toBe('slice_finished');
    expect(of(events, 'slice_finished')).toMatchObject([
      {
        sliceSeq: 2,
        state: 'passed',
        repos: [{ sliceSeq: 2, runRepoId: repo.runRepoId, bundleKey: expect.any(String) }],
      },
    ]);
    // No demo (a demo sandbox's job). The slice's own checkpoints go to its own key (the server picks it, R5).
    expect(of(events, 'demo_finished')).toEqual([]);
    expect(of(events, 'checkpoint_saved').length).toBeGreaterThan(0);
    expect(ctx.state.jobDone).toBe(true);
    // The ancestors' stand-ins never ran: the only slice reported running is slice 2.
    expect(of(events, 'slice_state').map((e) => [e.sliceSeq, e.state])).toEqual([
      [2, 'running'],
      [2, 'testing'],
      [2, 'passed'],
    ]);
  });

  it('a failing test case fails the slice: slice_finished says failed with the reason', async () => {
    const { ctx, events } = await sliceContext({ testVerdicts: { 'TP-2': 'fail' } });
    await runPhases(ctx, jobPhases);
    const [fin] = of(events, 'slice_finished');
    expect(fin).toMatchObject({ sliceSeq: 2, state: 'failed', reason: expect.stringMatching(/TP-2/) });
    // The failed slice's merged tasks are bundled for its draft PR.
    expect(fin!.repos[0]!.bundleKey).not.toBeNull();
    expect(ctx.state.jobDone).toBe(true);
  });

  it('stopped for the AI provider before the slice ended: its merged tasks are still bundled for a draft PR', async () => {
    const { ctx, events } = await sliceContext();
    await runPhases(ctx, [sliceInitPhase, sliceBasePhase, sliceSetupPhase, runPhase]);
    // As after the engine's `ai_unavailable`: the slice didn't end, then the server's cancel came.
    ctx.state.sliceStates = { ...ctx.state.sliceStates, 2: { state: 'testing' } };
    ctx.state.aiUnavailable = true;
    ctx.state.stopReason = 'user_cancelled';
    await sliceFinishPhase(ctx);
    const [fin] = of(events, 'slice_finished');
    expect(fin).toMatchObject({
      sliceSeq: 2,
      state: 'failed',
      reason: 'The run stopped before the slice finished.',
    });
    expect(fin!.repos[0]!.bundleKey).not.toBeNull();
  });

  it('slowPhase slice_finish: slice_finished waits ms after the bundle was saved', async () => {
    const { ctx, events } = await sliceContext({ slowPhase: { phase: 'slice_finish', ms: 5_000 } });
    await runPhases(ctx, [sliceInitPhase, sliceBasePhase, sliceSetupPhase, runPhase]);
    expect(of(events, 'slice_ready')).toHaveLength(1);
    vi.useFakeTimers();
    try {
      const finishing = sliceFinishPhase(ctx);
      await vi.advanceTimersByTimeAsync(4_999);
      expect(of(events, 'slice_finished')).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      await finishing;
      expect(of(events, 'slice_finished')).toMatchObject([{ sliceSeq: 2, state: 'passed' }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the main job of a sliced run ends after planning in API key mode', async () => {
    const { ctx, events } = await sliceContext();
    ctx.config = { ...ctx.config, job: 'main' };
    delete (ctx.config as { slice?: unknown }).slice;
    ctx.state.slices = [
      { seq: 1, title: 'S', summary: 's', parentSeq: null, repos: [ctx.config.repos[0]!.runRepoId] },
    ];
    ctx.state.tasks.set('1', {
      engineTaskId: '1',
      runRepoId: ctx.config.repos[0]!.runRepoId,
      title: 'T',
      spec: 's',
      dependsOn: [],
      sliceSeq: 1,
      state: 'not_started',
    });
    const mainJob = PHASES.find((p) => p.name === 'mainJobPhase')!;
    const ran: string[] = [];
    await runPhases(ctx, [mainJob, async () => void ran.push('run')]);
    expect(of(events, 'job_finished')).toHaveLength(1);
    expect(ran).toEqual([]);
    expect(ctx.state.jobDone).toBe(true);
  });
});

describe('a replacement slice sandbox restores the merged work (R5)', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
  });
  afterEach(() => {
    t.cleanup();
    vi.restoreAllMocks();
  });

  /**
   * Slice 1 of an unsliced run, replaced mid-run: tasks 1 and 2 merged on the engine's
   * integration branch (`graph/gx-api-1`), the slice branch still at the base (it only gets the
   * work when the engine run ends). The checkpoint holds every branch, as `saveCheckpoint` saves it.
   */
  async function replaced(opts: { engineBranch: boolean }) {
    const repo = repoConfig({ headBranch: 'gx/run_test', savedSetup: EMPTY_SETUP });
    const { ctx } = testContext({ workdir: t.dir, repos: [repo] });
    const dir = repoDir(ctx, repo.fullName);
    await sh(['init', '--quiet', '-b', repo.headBranch, dir]);
    writeFiles(dir, { 'README.md': '# api\n' });
    await sh(['add', '-A'], dir);
    await sh(['commit', '--quiet', '-m', 'Initial commit'], dir);
    const base = await sh(['rev-parse', 'HEAD'], dir);
    ctx.config.repos[0]!.baseSha = base;

    // The old sandbox's repo.
    const old = join(t.dir, 'old');
    await sh(['clone', '--quiet', dir, old]);
    await sh(['branch', `${repo.headBranch}-s1`, base], old);
    if (opts.engineBranch) {
      await sh(['checkout', '--quiet', '-b', 'graph/gx-api-1'], old);
      for (const n of ['1', '2']) {
        writeFiles(old, { [`task${n}.txt`]: `task ${n}\n` });
        await sh(['add', '-A'], old);
        await sh(['commit', '--quiet', '-m', `Merge graph-task/gx-api-1/${n}`], old);
      }
    }
    const stage = join(t.dir, 'stage');
    mkdirSync(join(stage, 'bundles'), { recursive: true });
    await sh(['bundle', 'create', '--quiet', join(stage, bundlePath(repo.runRepoId)), '--branches'], old);
    const archive = join(t.dir, 'checkpoint.tar.gz');
    execFileSync('tar', ['-czf', archive, '-C', stage, '.']);
    (ctx.api as unknown as { downloadToFile: unknown }).downloadToFile = async (
      url: string,
      file: string,
    ) => {
      copyFileSync(url, file);
      return { bytes: null };
    };

    const task = (id: string, dependsOn: string[]) => ({
      engineTaskId: id,
      runRepoId: repo.runRepoId,
      title: `Task ${id}`,
      spec: `Spec ${id}`,
      dependsOn,
      sliceSeq: 1,
    });
    const slice: SliceJobConfig = {
      seq: 1,
      title: 'Everything',
      summary: 'Everything the PRD asks for.',
      parentSeq: null,
      repos: [repo.runRepoId],
      ancestors: [],
      tasks: [task('1', []), task('2', ['1']), task('3', ['2'])],
      testCases: [],
      bases: [],
    };
    ctx.config = {
      ...ctx.config,
      job: 'slice',
      slice,
      restore: { checkpointUrl: archive, mergedEngineTaskIds: ['1', '2'] },
    };
    return { ctx, dir, repo };
  }

  it('brings the engine branch’s merged work onto the slice branch', async () => {
    const { ctx, dir, repo } = await replaced({ engineBranch: true });
    await sliceInitPhase(ctx);
    await sliceRestorePhase(ctx);
    const log = await sh(['log', '--format=%s', `${repo.headBranch}-s1`], dir);
    expect(log.split('\n')).toEqual([
      'Merge graph-task/gx-api-1/2',
      'Merge graph-task/gx-api-1/1',
      'Initial commit',
    ]);
    // The engine's branches don't stay behind for the new engine run to trip on.
    expect(await sh(['for-each-ref', 'refs/gx-restored/', 'refs/heads/graph/'], dir)).toBe('');
    expect(ctx.state.tasks.get('1')?.state).toBe('merged');
    expect(ctx.state.tasks.get('2')?.state).toBe('merged');
    expect(ctx.state.tasks.get('3')?.state).toBe('not_started');
  });

  it('ends as our error, not a question, when the merged work is not in the checkpoint', async () => {
    const { ctx } = await replaced({ engineBranch: false });
    await sliceInitPhase(ctx);
    await expect(sliceRestorePhase(ctx)).rejects.toThrow(
      /saved work of slice 1 couldn't be restored/,
    );
  });
});

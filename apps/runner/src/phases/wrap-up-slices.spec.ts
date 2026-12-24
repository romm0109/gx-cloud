import type { PlannedSlice, RunnerEvent } from '@graph-execution-cloud/contracts';
import type { FakeScenario } from '../agents/scenario.js';
import { repoDir } from '../repos.js';
import {
  bareRepo,
  repoConfig,
  sh,
  startGitServer,
  tempDir,
  testContext,
  writeFiles,
} from '../test/helpers.js';
import { clonePhase } from './clone.js';
import { prepareSliceWorktrees, sliceRepoDir } from './slices.js';
import { rootsDown } from './wrap-up-slices.js';
import { wrapUpPhase } from './wrap-up.js';

const TOKEN = 'gxr_wrap_up_slices_token_42';
type Finished = Extract<RunnerEvent, { type: 'finished' }>;

/**
 * The sliced wrap-up (stacked-slices PRD §7.6): slices 1 and 2 are roots, 3 builds on 1, 4 on 2.
 * Slice 2 failed, so 4 was skipped.
 */
const SLICES: PlannedSlice[] = [
  { seq: 1, title: 'Cart', summary: 'Cart.', parentSeq: null, repos: [] },
  { seq: 2, title: 'Receipts', summary: 'Receipts.', parentSeq: null, repos: [] },
  { seq: 3, title: 'Checkout', summary: 'Checkout.', parentSeq: 1, repos: [] },
  { seq: 4, title: 'Refunds', summary: 'Refunds.', parentSeq: 2, repos: [] },
];

describe('rootsDown', () => {
  it('puts every parent before its children', () => {
    const s = [
      { ...SLICES[2]!, seq: 1, parentSeq: 3 },
      { ...SLICES[0]!, seq: 3, parentSeq: null },
      { ...SLICES[1]!, seq: 2, parentSeq: 1 },
    ];
    expect(rootsDown(s).map((x) => x.seq)).toEqual([3, 1, 2]);
  });
});

describe('wrapUpPhase on a sliced run', () => {
  let t: ReturnType<typeof tempDir>;
  let server: Awaited<ReturnType<typeof startGitServer>>;
  beforeEach(async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    t = tempDir();
    server = await startGitServer(`${t.dir}/remote`, TOKEN);
  });
  afterEach(async () => {
    await server.close();
    t.cleanup();
    vi.restoreAllMocks();
  });

  async function moveBase(files: Record<string, string>) {
    const work = `${t.dir}/later-${Math.random().toString(36).slice(2)}`;
    await sh(['clone', '--quiet', `${t.dir}/remote/acme/api.git`, work]);
    writeFiles(work, files);
    await sh(['add', '-A'], work);
    await sh(['commit', '--quiet', '-m', 'Base moved'], work);
    await sh(['push', '--quiet', 'origin', 'HEAD:main'], work);
    return sh(['rev-parse', 'HEAD'], work);
  }

  /** Builds slices 1, 3 (on 1) and 2 in their worktrees, as the scheduler would. */
  async function setUp(scenario: FakeScenario | null = null) {
    const base = await bareRepo(`${t.dir}/remote`, 'acme/api', {
      'src/app.ts': 'export const a = 1;\n',
      'src/shared.ts': 'export const s = 1;\n',
    });
    const repo = repoConfig({ baseSha: base, headBranch: 'gx/run_test' });
    const r = testContext({
      workdir: `${t.dir}/work`,
      repos: [repo],
      gitUrl: server.url,
      token: TOKEN,
      scenario,
    });
    await clonePhase(r.ctx);
    r.events.length = 0;
    const slices = SLICES.map((s) => ({ ...s, repos: [repo.runRepoId] }));
    r.ctx.state.slices = slices;
    r.ctx.state.sliceStates = {
      1: { state: 'passed' },
      2: { state: 'failed', reason: 'Test case TP-2 failed.' },
      3: {
        state: 'passed',
        results: [
          { id: 'TP-1', title: 'Cart keeps items', runRepoId: repo.runRepoId, verdict: 'pass' },
          { id: 'TP-3', title: 'Checkout pays', runRepoId: repo.runRepoId, verdict: 'pass' },
        ],
      },
      4: { state: 'skipped', reason: "Slice 2 didn't finish." },
    };
    r.ctx.state.testCases = [
      { id: 'TP-1', title: 'Cart keeps items', steps: [], expected: '', runRepoId: repo.runRepoId, slice: 1 },
      { id: 'TP-3', title: 'Checkout pays', steps: [], expected: '', runRepoId: repo.runRepoId, slice: 3 },
    ];
    for (const [seq, state] of [[1, 'merged'], [2, 'merged'], [3, 'merged'], [4, 'not_done']] as const)
      r.ctx.state.tasks.set(`t${seq}`, {
        engineTaskId: `t${seq}`,
        runRepoId: repo.runRepoId,
        title: `Task ${seq}`,
        spec: 's',
        dependsOn: [],
        sliceSeq: seq,
        state,
      });
    const work = async (seq: number, files: Record<string, string>) => {
      await prepareSliceWorktrees(r.ctx, slices, seq);
      const dir = sliceRepoDir(r.ctx, seq, repo.fullName);
      writeFiles(dir, files);
      await sh(['add', '-A'], dir);
      await sh(['commit', '--quiet', '-m', `Slice ${seq}`], dir);
      return dir;
    };
    const s1 = await work(1, { 'src/cart.ts': 'export const cart = 1;\n' });
    const s3 = await work(3, {
      'src/checkout.ts': 'export const checkout = 1;\n',
      'src/shared.ts': 'export const s = 3;\n',
    });
    const s2 = await work(2, { 'src/receipts.ts': 'export const r = 1;\n' });
    const main = repoDir(r.ctx, repo.fullName);
    return { ...r, repo, base, s1, s2, s3, main };
  }

  const finished = (events: RunnerEvent[]) =>
    events.find((e): e is Finished => e.type === 'finished')!;
  const isAncestor = (dir: string, a: string, b: string) =>
    sh(['merge-base', '--is-ancestor', a, b], dir).then(
      () => true,
      () => false,
    );

  type Ready = Extract<RunnerEvent, { type: 'slice_ready' }>;
  const readyEvents = (events: RunnerEvent[]) =>
    events.filter((e): e is Ready => e.type === 'slice_ready');

  it('sends slice_ready for passed slices restored without it, on the start base, and bundles a failed slice’s merged tasks for its draft PR', async () => {
    const s = await setUp();
    const latest = await moveBase({ 'docs/new.md': '# new\n' });
    await wrapUpPhase(s.ctx);

    const key = `runs/test/slice_bundles/${s.repo.runRepoId}`;
    const ready = readyEvents(s.events);
    expect(ready.map((e) => e.sliceSeq)).toEqual([1, 3]);
    expect(ready[0]!.repos).toEqual([
      {
        sliceSeq: 1,
        runRepoId: s.repo.runRepoId,
        bundleKey: key,
        finalBaseSha: s.base,
        setupFileAdded: false,
        // What the slice changed against its stack base (run metrics).
        files: [{ path: 'src/cart.ts', added: 1, deleted: 0 }],
      },
    ]);
    expect(ready[1]!.repos).toEqual([
      {
        sliceSeq: 3,
        runRepoId: s.repo.runRepoId,
        bundleKey: key,
        finalBaseSha: s.base,
        setupFileAdded: false,
        // Against slice 1's branch, which it stacks on: not slice 1's own file.
        files: [
          { path: 'src/checkout.ts', added: 1, deleted: 0 },
          { path: 'src/shared.ts', added: 1, deleted: 1 },
        ],
        testCases: [
          { id: 'TP-1', title: 'Cart keeps items', repo: 'acme/api', verdict: 'pass', slice: 1 },
          { id: 'TP-3', title: 'Checkout pays', repo: 'acme/api', verdict: 'pass', slice: 3 },
        ],
      },
    ]);
    // One bundle per passed slice and one for the failed slice 2 (its draft PR), each with only its
    // own branch; none for `finished`.
    const bundles = s.uploads.filter((u) => u.input.kind === 'slice_bundle');
    expect(bundles.map((u) => u.input.sliceSeq)).toEqual([1, 3, 2]);
    expect(bundles[1]!.body).toContain('refs/heads/gx/run_test-s3');
    expect(bundles[1]!.body).not.toContain('refs/heads/gx/run_test-s1');
    expect(s.uploads.filter((u) => u.input.kind === 'bundle')).toHaveLength(0);
    expect(s.events.findIndex((e) => e.type === 'slice_ready')).toBeLessThan(
      s.events.findIndex((e) => e.type === 'finished'),
    );
    expect(s.ctx.state.sliceStates?.[1]?.ready).toBe(true);

    const f = finished(s.events);
    expect(f.slices!.map((x) => [x.sliceSeq, x.bundleKey])).toEqual([
      [1, null],
      [2, key],
      [3, null],
      [4, null],
    ]);
    expect(f.slices!.find((x) => x.sliceSeq === 3)!.testCases).toHaveLength(2);
    expect(f.repos).toEqual([
      {
        runRepoId: s.repo.runRepoId,
        bundleKey: null,
        finalBaseSha: s.base,
        setupFileAdded: false,
      },
    ]);
    expect('demoPending' in f).toBe(false);
    // The newer base is never merged, not into the roots nor the failed slice.
    expect(await isAncestor(s.main, latest, 'gx/run_test-s1')).toBe(false);
    expect(await isAncestor(s.main, 'gx/run_test-s1', 'gx/run_test-s3')).toBe(true);
    expect(await isAncestor(s.main, latest, 'gx/run_test-s2')).toBe(false);
  });

  it('leaves the slices that sent slice_ready when they passed as they are', async () => {
    const s = await setUp();
    await moveBase({ 'docs/new.md': '# new\n' });
    const s1Before = await sh(['rev-parse', 'gx/run_test-s1'], s.main);
    s.ctx.state.sliceStates![1] = { state: 'passed', ready: true };
    s.ctx.state.sliceStates![3] = { ...s.ctx.state.sliceStates![3]!, ready: true };
    await wrapUpPhase(s.ctx);
    expect(readyEvents(s.events)).toHaveLength(0);
    // Only the failed slice 2's bundle (its draft PR).
    expect(
      s.uploads
        .filter((u) => u.input.kind !== 'checkpoint')
        .map((u) => [u.input.kind, u.input.sliceSeq]),
    ).toEqual([['slice_bundle', 2]]);
    expect(await sh(['rev-parse', 'gx/run_test-s1'], s.main)).toBe(s1Before);
    // Only the failed slice’s merged tasks are bundled (its draft PR).
    expect(finished(s.events).slices!.map((x) => [x.sliceSeq, x.bundleKey !== null])).toEqual([
      [1, false],
      [2, true],
      [3, false],
      [4, false],
    ]);
  });

  it('fails the run with an OursError when the child still conflicts with its parent and the resolver cannot fix it', async () => {
    const s = await setUp({ baseConflict: 'unresolvable' } as FakeScenario);
    // Slice 1 changed the file slice 3 changed, after slice 3 was built.
    writeFiles(s.s1, { 'src/shared.ts': 'export const s = 9;\n' });
    await sh(['add', '-A'], s.s1);
    await sh(['commit', '--quiet', '-m', 'Slice 1 again'], s.s1);
    await expect(wrapUpPhase(s.ctx)).rejects.toMatchObject({
      name: 'OursError',
      kind: 'ours',
    });
    // The merge was undone: slice 3's worktree is clean.
    expect(await sh(['status', '--porcelain'], s.s3)).toBe('');
    // The merge is recorded for the run metrics: conflicted, not resolved.
    expect(s.events.filter((e) => e.type === 'merge_recorded')).toEqual([
      expect.objectContaining({
        kind: 'parent_into_slice',
        sliceSeq: 3,
        runRepoId: s.repo.runRepoId,
        sourceRef: 'gx/run_test-s1',
        conflicted: true,
        conflictedFiles: ['src/shared.ts'],
        outcome: 'unresolved',
        resolverAttempts: 2,
        detail: expect.stringContaining("Couldn't resolve the conflicts"),
      }),
    ]);
  });

  it('records a conflict with the parent that the resolver fixed', async () => {
    const s = await setUp();
    writeFiles(s.s1, { 'src/shared.ts': 'export const s = 9;\n' });
    await sh(['add', '-A'], s.s1);
    await sh(['commit', '--quiet', '-m', 'Slice 1 again'], s.s1);
    await wrapUpPhase(s.ctx);
    expect(s.events.filter((e) => e.type === 'merge_recorded')).toEqual([
      expect.objectContaining({
        kind: 'parent_into_slice',
        sliceSeq: 3,
        conflicted: true,
        conflictedFiles: ['src/shared.ts'],
        outcome: 'resolved',
        resolverAttempts: 1,
        detail: null,
      }),
    ]);
  });

  it('builds on the start base after a cancel', async () => {
    const s = await setUp();
    const latest = await moveBase({ 'docs/new.md': '# new\n' });
    s.ctx.state.stopReason = 'user_cancelled';
    await wrapUpPhase(s.ctx);
    const f = finished(s.events);
    expect(f.outcome).toBe('partial');
    expect(
      readyEvents(s.events).map((e) => [e.sliceSeq, e.repos[0]!.finalBaseSha]),
    ).toEqual([
      [1, s.base],
      [3, s.base],
    ]);
    expect(await isAncestor(s.main, latest, 'gx/run_test-s1')).toBe(false);
  });
});

import {
  runnerCommands,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  tasks,
  withTx,
} from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { deadlineRun } from '../../../test/deadlines.js';
import {
  createTestDeps,
  runJobsUntilIdle,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import type { SandboxSpec } from '../../providers/sandbox/index.js';
import { compute } from '../deadlines/compute.js';
import { PLAN_LIMITS } from '../usage/limits.js';
import { seedGrant } from '../../../test/usage.js';
import { slicesWaitingForSandbox } from './admission.js';
import { insertSandboxRow } from './jobs.js';
import { scheduleSlices } from './slice-jobs.js';

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});
beforeEach(() => {
  deps.clock.set(TEST_START_TIME);
  deps.fakes.sandboxes.calls.length = 0;
});

const MIN = 60_000;

/** A `running` sliced run with slices `shape` (seq → parent seq) in the one repo, no sandboxes yet. */
async function slicedRun(shape: Record<number, number | null>) {
  const r = await deadlineRun(deps, 'running');
  await deps.db
    .update(runs)
    .set({ limits: PLAN_LIMITS.free })
    .where(eq(runs.id, r.run.id));
  const byseq = new Map<number, string>();
  for (const [s, parent] of Object.entries(shape)) {
    const [row] = await deps.db
      .insert(slices)
      .values({
        runId: r.run.id,
        seq: Number(s),
        title: `S${s}`,
        summary: `slice ${s}`,
        parentSliceId: parent === null ? null : (byseq.get(parent) ?? null),
      })
      .returning();
    byseq.set(Number(s), row!.id);
    await deps.db.insert(sliceRepos).values({
      sliceId: row!.id,
      runRepoId: r.runRepo.id,
      headBranch: `gx/run-s${s}`,
      baseRef: 'main',
    });
    await deps.db.insert(tasks).values({
      runId: r.run.id,
      seq: Number(s),
      engineTaskId: `t${s}`,
      runRepoId: r.runRepo.id,
      sliceId: row!.id,
      title: `Task ${s}`,
      spec: `do ${s}`,
      provider: 'claude',
    });
  }
  return { ...r, sliceIds: byseq };
}

const schedule = async (runId: string) => {
  await withTx(deps.db, (tx) => scheduleSlices(tx, deps, runId));
  await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
};
const sliceSandboxes = (runId: string) =>
  deps.db
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'slice')));
const creates = () =>
  deps.fakes.sandboxes.calls
    .filter((c) => c.method === 'create')
    .map((c) => c.args[0] as SandboxSpec);

async function runnerCall(token: string, path: string, body: unknown) {
  const res = await app.inject({
    method: 'POST',
    url: `/runner/v1/${path}`,
    headers: { authorization: `Bearer ${token}` },
    payload: body as object,
  });
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
}
const tokenOf = (spec: SandboxSpec) => spec.env.GX_RUN_TOKEN!;

describe('slice sandboxes, scheduled by the server (R4)', () => {
  it('creates the child’s sandbox only after the parent passes', async () => {
    const r = await slicedRun({ 1: null, 2: 1 });
    await schedule(r.run.id);
    let rows = await sliceSandboxes(r.run.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ job: 'slice', sliceId: r.sliceIds.get(1), generation: 1 });
    // Scheduling again changes nothing.
    await schedule(r.run.id);
    expect(await sliceSandboxes(r.run.id)).toHaveLength(1);

    const parent = creates()[0]!;
    expect(parent).toMatchObject({ job: 'slice', slot: r.sliceIds.get(1) });
    const token = tokenOf(parent);
    // The hello says what the sandbox builds.
    const config = await runnerCall(token, 'hello', { generation: 1 });
    expect(config).toMatchObject({
      job: 'slice',
      slice: { seq: 1, tasks: [{ engineTaskId: 't1', sliceSeq: 1 }], bases: [] },
    });

    await runnerCall(token, 'events', {
      seq: 1,
      events: [
        {
          type: 'slice_finished',
          sliceSeq: 1,
          state: 'passed',
          repos: [
            {
              sliceSeq: 1,
              runRepoId: r.runRepo.id,
              bundleKey: 'runs/x/slice_bundles/s1.bundle',
              setupFileAdded: false,
              finalBaseSha: 'a'.repeat(40),
            },
          ],
        },
      ],
    });
    await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
    rows = await sliceSandboxes(r.run.id);
    expect(rows).toHaveLength(2);
    // The parent's sandbox is destroyed when its job ends.
    expect(rows.find((x) => x.sliceId === r.sliceIds.get(1))!.status).toBe('destroyed');
    const child = creates().find((s) => s.slot === r.sliceIds.get(2))!;
    expect(child).toBeDefined();
    // The child builds on the parent's code bundle.
    const childConfig = await runnerCall(tokenOf(child), 'hello', { generation: 1 });
    expect(childConfig.slice).toMatchObject({
      seq: 2,
      parentSeq: 1,
      bases: [{ runRepoId: r.runRepo.id, sliceSeq: 1 }],
      ancestors: [{ seq: 1, repos: [r.runRepo.id] }],
    });
    expect(childConfig.slice.bases[0].url).toContain('slice_bundles/s1.bundle');
    // The run moves to opening_prs only once no slice is left to build.
    expect((await deps.db.select().from(runs).where(eq(runs.id, r.run.id)))[0]!.status).toBe('running');
    await runnerCall(tokenOf(child), 'events', {
      seq: 1,
      events: [
        {
          type: 'slice_finished',
          sliceSeq: 2,
          state: 'passed',
          repos: [],
        },
      ],
    });
    expect((await deps.db.select().from(runs).where(eq(runs.id, r.run.id)))[0]!.status).toBe('opening_prs');
  });

  it('creates two sandboxes at once for two root slices, and the provider holds both', async () => {
    const r = await slicedRun({ 1: null, 2: null });
    await schedule(r.run.id);
    expect(await sliceSandboxes(r.run.id)).toHaveLength(2);
    const specs = creates();
    expect(specs).toHaveLength(2);
    expect(new Set(specs.map((s) => s.slot)).size).toBe(2);
    const live = [...deps.fakes.sandboxes.sandboxes.values()].filter((s) => s.spec.runId === r.run.id);
    expect(live).toHaveLength(2);
    // Each is found by its own tags.
    for (const s of specs) {
      const found = await deps.fakes.sandboxes.findByTags(r.run.id, 1, 'slice', s.slot);
      expect(found).not.toBeNull();
    }
    // Each token finds its own sandbox, not "the latest of the run".
    for (const s of specs) {
      const cfg = await runnerCall(tokenOf(s), 'hello', { generation: 1 });
      expect(cfg.slice.seq).toBe(s.slot === r.sliceIds.get(1) ? 1 : 2);
    }
  });

  it('skips the children of a failed slice and ends the run when nothing is left', async () => {
    const r = await slicedRun({ 1: null, 2: 1 });
    await schedule(r.run.id);
    const token = tokenOf(creates()[0]!);
    await runnerCall(token, 'hello', { generation: 1 });
    await runnerCall(token, 'events', {
      seq: 1,
      events: [{ type: 'slice_finished', sliceSeq: 1, state: 'failed', reason: 'tests failed', repos: [] }],
    });
    const rows = await deps.db.select().from(slices).where(eq(slices.runId, r.run.id));
    expect(rows.find((s) => s.seq === 1)!.state).toBe('failed');
    expect(rows.find((s) => s.seq === 2)).toMatchObject({
      state: 'skipped',
      failureReason: "Slice 1 didn't finish.",
    });
    // Nothing to publish (no merged task): the run ends at once (`settlePublishedRun`).
    expect((await deps.db.select().from(runs).where(eq(runs.id, r.run.id)))[0]!.status).toBe('partial');
  });
});

describe('compute of a sliced run (R9)', () => {
  it('counts while a slice sandbox builds, and the watchdog stops the run out_of_hours when the balance is used up', async () => {
    const r = await slicedRun({ 1: null, 2: null });
    await schedule(r.run.id);
    const specs = creates();
    for (const s of specs) await runnerCall(tokenOf(s), 'hello', { generation: 1 });
    // The first slice starts building: counting starts; the second isn't building yet.
    await runnerCall(tokenOf(specs[0]!), 'events', {
      seq: 1,
      events: [{ type: 'slice_state', sliceSeq: 1, state: 'running' }],
    });
    let run = (await deps.db.select().from(runs).where(eq(runs.id, r.run.id)))[0]!;
    expect(run.computeCountingSince).not.toBeNull();

    // Past the granted 8 h: the run stops out_of_hours (nothing merged: it ends at once), no hard_stop.
    await seedGrant(deps, r.user.id, 8 * 60 * MIN);
    await deps.db.update(runs).set({ computeCountingSince: new Date(TEST_START_TIME.getTime() - 479 * MIN) }).where(eq(runs.id, r.run.id));
    await compute.handle(deps, r.user.id, new Date(TEST_START_TIME.getTime() + 5 * MIN));
    run = (await deps.db.select().from(runs).where(eq(runs.id, r.run.id)))[0]!;
    expect(run).toMatchObject({ status: 'cancelled', endReason: 'out_of_hours', computeCountingSince: null });
    expect(
      await deps.db.select().from(runnerCommands).where(and(eq(runnerCommands.runId, r.run.id), eq(runnerCommands.type, 'hard_stop'))),
    ).toEqual([]);
  });

  it('a hard stop delivers only to the sandbox it is for', async () => {
    const r = await slicedRun({ 1: null, 2: null });
    await schedule(r.run.id);
    const [a, b] = creates();
    for (const s of [a!, b!]) await runnerCall(tokenOf(s), 'hello', { generation: 1 });
    const rows = await sliceSandboxes(r.run.id);
    const rowA = rows.find((x) => x.sliceId === a!.slot)!;
    await deps.db.insert(runnerCommands).values({ runId: r.run.id, type: 'hard_stop', payload: { reason: 'compute_limit' }, sandboxId: rowA.id });
    const poll = async (s: SandboxSpec) =>
      (
        await app.inject({
          method: 'GET',
          url: '/runner/v1/commands?wait=0',
          headers: { authorization: `Bearer ${tokenOf(s)}` },
        })
      ).json().commands;
    expect(await poll(a!)).toHaveLength(1);
    expect(await poll(b!)).toHaveLength(0);
  });
});

describe('sandbox names', () => {
  it('differ for slices whose time-ordered ids share their first characters', async () => {
    const { sandboxSuffix } = await import('../../providers/sandbox/types.js');
    const a = '01a22128-cd8f-73f4-86ce-6f397c4b0600';
    const b = '01a22128-cd8f-73f4-9a11-1d2e3f4a5b6c';
    expect(sandboxSuffix('slice', a)).not.toBe(sandboxSuffix('slice', b));
    expect(sandboxSuffix('main')).toBe('');
  });
});

describe('the per-run cap on slice sandboxes (R-SLICE)', () => {
  const withCap = async (cap: number, fn: () => Promise<void>) => {
    const before = deps.config.SLICE_SANDBOXES_PER_RUN;
    deps.config.SLICE_SANDBOXES_PER_RUN = cap;
    try {
      await fn();
    } finally {
      deps.config.SLICE_SANDBOXES_PER_RUN = before;
    }
  };
  const roots = { 1: null, 2: null, 3: null, 4: null };

  it('starts 3 of 4 ready slices, labels the 4th, and starts it when one sandbox is freed', () =>
    withCap(3, async () => {
      const r = await slicedRun(roots);
      await schedule(r.run.id);
      const rows = await sliceSandboxes(r.run.id);
      expect(rows.map((x) => x.sliceId).sort()).toEqual(
        [1, 2, 3].map((n) => r.sliceIds.get(n)!).sort(),
      );
      expect(await slicesWaitingForSandbox(deps.db, r.run.id, 3)).toEqual(
        new Set([r.sliceIds.get(4)!]),
      );
      // Scheduling again changes nothing.
      await schedule(r.run.id);
      expect(await sliceSandboxes(r.run.id)).toHaveLength(3);

      const first = creates().find((c) => c.slot === r.sliceIds.get(1))!;
      await runnerCall(tokenOf(first), 'events', {
        seq: 1,
        events: [{ type: 'slice_finished', sliceSeq: 1, state: 'passed', repos: [] }],
      });
      await runJobsUntilIdle(deps, { only: ['create_sandbox', 'destroy_sandbox'] });
      const after = await sliceSandboxes(r.run.id);
      expect(after.find((x) => x.sliceId === r.sliceIds.get(4))).toBeDefined();
      expect(await slicesWaitingForSandbox(deps.db, r.run.id, 3)).toEqual(new Set());
    }));

  it('cap 0 starts every ready slice', () =>
    withCap(0, async () => {
      const r = await slicedRun(roots);
      await schedule(r.run.id);
      expect(await sliceSandboxes(r.run.id)).toHaveLength(4);
      expect(await slicesWaitingForSandbox(deps.db, r.run.id, 0)).toEqual(new Set());
    }));

  it('does not count the main and demo sandboxes', () =>
    withCap(3, async () => {
      const r = await slicedRun({ 1: null, 2: null, 3: null });
      await withTx(deps.db, async (tx) => {
        await insertSandboxRow(tx, deps, { runId: r.run.id, generation: 1 });
        await insertSandboxRow(tx, deps, {
          runId: r.run.id,
          generation: 1,
          job: 'demo',
          sliceId: r.sliceIds.get(1)!,
        });
      });
      await schedule(r.run.id);
      expect(await sliceSandboxes(r.run.id)).toHaveLength(3);
    }));

  it('leaves a Codex subscription run alone', () =>
    withCap(3, async () => {
      const r = await slicedRun(roots);
      await deps.db
        .update(runs)
        .set({ provider: 'codex', accessMode: 'subscription' })
        .where(eq(runs.id, r.run.id));
      await withTx(deps.db, async (tx) => {
        expect(await scheduleSlices(tx, deps, r.run.id)).toEqual([]);
      });
      expect(await sliceSandboxes(r.run.id)).toHaveLength(0);
      expect(await slicesWaitingForSandbox(deps.db, r.run.id, 3)).toEqual(new Set());
    }));
});

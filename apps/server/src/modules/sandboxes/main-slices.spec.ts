import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DemoView } from '@graph-execution-cloud/contracts';
import {
  notifications,
  runnerCommands,
  runs,
  sandboxes,
  slices,
  tasks,
  withTx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  runJobsUntilIdle,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedSandbox } from '../../../test/runs.js';
import { seedSlicedRun, type SliceDef } from '../../../test/sliced-run.js';
import { buildApp } from '../../app.js';
import type { SandboxSpec } from '../../providers/sandbox/index.js';
import { checkSandboxes, checkSteps } from '../deadlines/watchdog.js';
import { cancelRun } from '../runs/cancel.js';
import { resumeRun } from '../runs/resume.js';
import { getRunStatusForAgent } from '../runs/service.js';
import { DEMO_TIMEOUT_MS } from './demo-jobs.js';
import { scheduleSlices } from './slice-jobs.js';

/**
 * A Codex subscription run (R4, T21): no slice or demo sandbox. The main sandbox gets one
 * `build_slice` at a time, then the slice's `record_demo`; the slice's PR is queued before the next
 * slice's build is sent.
 */

let deps: TestDeps;
let app: FastifyInstance;
let tmp: string;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
  tmp = mkdtempSync(join(tmpdir(), 'gx-main-slices-spec-'));
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => {
  deps.clock.set(TEST_START_TIME);
  deps.fakes.sandboxes.calls.length = 0;
});

const MIN = 60_000;

/** Two stacked slices, both pending: `Cart` (1) and `Checkout` (2, on 1). */
const STACKED: SliceDef[] = [
  {
    seq: 1,
    title: 'Cart',
    state: 'pending',
    parent: null,
    tasks: [{ title: 'Add the cart', state: 'not_started' }],
    files: { 'src/cart.ts': 'export const cart = 1;\n' },
  },
  {
    seq: 2,
    title: 'Checkout',
    state: 'pending',
    parent: 1,
    tasks: [{ title: 'Add checkout', state: 'not_started' }],
    files: { 'src/checkout.ts': 'export const checkout = 1;\n' },
  },
];

let batch = 0;
const call = (token: string, method: 'GET' | 'POST', url: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/runner/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    ...(payload !== undefined ? { payload: payload as object } : {}),
  });
const send = async (token: string, events: unknown[]) => {
  const res = await call(token, 'POST', '/events', { seq: ++batch, events });
  expect(res.statusCode, res.body).toBe(200);
};

/** A running Codex subscription run with two stacked pending slices and its live main sandbox. */
async function codexRun() {
  const s = await seedSlicedRun(deps, tmp, { slices: STACKED, status: 'running' });
  await deps.db
    .update(runs)
    .set({ provider: 'codex', accessMode: 'subscription' })
    .where(eq(runs.id, s.run.id));
  // The seeded main sandbox has no token: this one replaces it.
  await deps.db.delete(sandboxes).where(eq(sandboxes.runId, s.run.id));
  const main = await seedSandbox(deps, s.run.id, { status: 'running' });
  await deps.db
    .update(sandboxes)
    .set({ lastSeenAt: deps.clock.now() })
    .where(eq(sandboxes.id, main.sandbox.id));
  return { ...s, main };
}

type Run = Awaited<ReturnType<typeof codexRun>>;

/** The run's `build_slice` / `record_demo` commands, in order: `[type, sliceSeq, sandboxId]`. */
const steps = async (runId: string) =>
  (
    await deps.db
      .select()
      .from(runnerCommands)
      .where(eq(runnerCommands.runId, runId))
      .orderBy(asc(runnerCommands.createdAt), asc(runnerCommands.id))
  )
    .filter((c) => c.type === 'build_slice' || c.type === 'record_demo')
    .map((c) => [c.type, (c.payload as { sliceSeq: number }).sliceSeq, c.sandboxId]);

const jobsOf = async (task: string, runId: string) =>
  (
    await deps.pool.query<{ key: string }>(
      `select key from graphile_worker.jobs where task_identifier = $1 and key like $2 order by id`,
      [task, `%${runId}%`],
    )
  ).rows.map((r) => r.key);

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const sandboxOf = async (id: string) =>
  (await deps.db.select().from(sandboxes).where(eq(sandboxes.id, id)))[0]!;
const sliceOf = async (runId: string, seq: number) =>
  (
    await deps.db
      .select()
      .from(slices)
      .where(and(eq(slices.runId, runId), eq(slices.seq, seq)))
  )[0]!;

/** The planner's list is in: `tasks_planned` schedules the root slices this way. */
const planned = (runId: string) => withTx(deps.db, (tx) => scheduleSlices(tx, deps, runId));

/** The main sandbox's long poll: its commands, each acked as the runner acks them (at once). */
async function pollAndAck(token: string) {
  const res = await call(token, 'GET', '/commands?wait=0');
  expect(res.statusCode).toBe(200);
  const { commands } = res.json() as { commands: { id: string; type: string; payload: unknown }[] };
  for (const c of commands)
    expect((await call(token, 'POST', `/commands/${c.id}/ack`, {})).statusCode).toBe(200);
  return commands.map((c) => [c.type, c.payload]);
}

/** The main sandbox builds slice `seq` and it passes: `slice_state`s, `slice_ready`, then `slice_finished`. */
async function buildPasses(s: Run, seq: number, opts: { finish?: boolean } = {}) {
  const bundleKey = await s.sliceBundle(seq);
  const repo = { runRepoId: s.rr.id, bundleKey, finalBaseSha: s.base, setupFileAdded: false };
  await send(s.main.token, [{ type: 'slice_state', sliceSeq: seq, state: 'running' }]);
  await send(s.main.token, [
    { type: 'slice_ready', sliceSeq: seq, repos: [repo] },
    { type: 'slice_state', sliceSeq: seq, state: 'passed' },
  ]);
  const finish = () =>
    send(s.main.token, [
      { type: 'slice_finished', sliceSeq: seq, state: 'passed', repos: [{ ...repo, sliceSeq: seq }] },
    ]);
  if (opts.finish !== false) await finish();
  return finish;
}

const recordedView = (runId: string, seq: number): DemoView => {
  const p = `runs/${runId}/demo/s${seq}/`;
  return {
    status: 'recorded',
    reason: null,
    detail: null,
    manifestKey: `${p}manifest.json`,
    plan: `Shows slice ${seq}.`,
    videos: [],
    gifKey: null,
    api: [],
    cli: [{ title: 'List', command: 'gx ls', output: '1 item' }],
    mocked: [],
    problems: [],
  };
};

async function demoRecorded(s: Run, seq: number) {
  const view = recordedView(s.run.id, seq);
  await deps.store.put(view.manifestKey!, Buffer.from(JSON.stringify(view)));
  await send(s.main.token, [
    {
      type: 'demo_finished',
      sliceSeq: seq,
      demo: { status: 'recorded', reason: null, detail: null, manifestKey: view.manifestKey },
      repos: [],
    },
  ]);
}

const demoFailed = (s: Run, seq: number) =>
  send(s.main.token, [
    {
      type: 'demo_finished',
      sliceSeq: seq,
      demo: { status: 'skipped', reason: 'agent_failed', detail: 'fake demo failure', manifestKey: null },
      repos: [],
    },
  ]);

describe('a Codex subscription run builds in its main sandbox, one step at a time', () => {
  it('build_slice 1, then record_demo 1, then publish_slice 1 before build_slice 2; no slice or demo sandbox', async () => {
    const s = await codexRun();
    const mainId = s.main.sandbox.id;

    await planned(s.run.id);
    expect(await jobsOf('create_sandbox', s.run.id)).toEqual([]);
    expect(await steps(s.run.id)).toEqual([['build_slice', 1, mainId]]);
    // Scheduling again sends nothing more: slice 1 builds.
    await planned(s.run.id);
    expect(await steps(s.run.id)).toHaveLength(1);
    expect(await pollAndAck(s.main.token)).toEqual([['build_slice', { sliceSeq: 1 }]]);
    await planned(s.run.id);
    expect(await steps(s.run.id)).toHaveLength(1);

    // The slice passed, but its build isn't over before its `slice_finished`.
    const finish = await buildPasses(s, 1, { finish: false });
    await planned(s.run.id);
    expect(await steps(s.run.id)).toHaveLength(1);
    await finish();
    // The demo comes before slice 2's build, with the demo's 40-minute deadline.
    expect(await steps(s.run.id)).toEqual([
      ['build_slice', 1, mainId],
      ['record_demo', 1, mainId],
    ]);
    expect((await sandboxOf(mainId)).stepDeadlineAt).toEqual(
      new Date(TEST_START_TIME.getTime() + DEMO_TIMEOUT_MS),
    );
    expect(await jobsOf('create_sandbox', s.run.id)).toEqual([]);
    expect(await jobsOf('publish_slice', s.run.id)).toEqual([]);
    expect(await pollAndAck(s.main.token)).toEqual([['record_demo', { sliceSeq: 1 }]]);
    await planned(s.run.id);
    expect(await steps(s.run.id)).toHaveLength(2);

    await demoRecorded(s, 1);
    expect((await sliceOf(s.run.id, 1)).demo).toMatchObject({ status: 'recorded' });
    expect(await jobsOf('publish_slice', s.run.id)).toEqual([`publish_slice:${s.run.id}:1`]);
    expect(await steps(s.run.id)).toEqual([
      ['build_slice', 1, mainId],
      ['record_demo', 1, mainId],
      ['build_slice', 2, mainId],
    ]);
    expect((await sandboxOf(mainId)).stepDeadlineAt).toBeNull();

    // get_run_status lists the one sandbox: the main one.
    const status = await getRunStatusForAgent(deps, s.user.id, toApiId('run', s.run.id));
    expect(status.sandboxes).toEqual([{ job: 'main', sliceSeq: null, state: 'running' }]);

    // Slice 2 passes and gets its demo; the run moves to opening_prs once nothing is left to build.
    expect(await pollAndAck(s.main.token)).toEqual([['build_slice', { sliceSeq: 2 }]]);
    await buildPasses(s, 2);
    expect((await steps(s.run.id)).at(-1)).toEqual(['record_demo', 2, mainId]);
    expect((await runOf(s.run.id)).status).toBe('opening_prs');
    await demoRecorded(s, 2);
    expect(await jobsOf('publish_slice', s.run.id)).toContain(`publish_slice:${s.run.id}:2`);
    expect(await steps(s.run.id)).toHaveLength(4);
    expect(await jobsOf('create_sandbox', s.run.id)).toEqual([]);
  });

  it('counts compute only while the main sandbox builds a slice', async () => {
    const s = await codexRun();
    await planned(s.run.id);
    await pollAndAck(s.main.token);
    await send(s.main.token, [{ type: 'slice_state', sliceSeq: 1, state: 'running' }]);
    expect((await runOf(s.run.id)).computeCountingSince).not.toBeNull();
    await buildPasses(s, 1);
    // Recording the demo doesn't count.
    expect((await runOf(s.run.id)).computeCountingSince).toBeNull();
  });

  it('a failed demo is recorded once more, then "No demo"; the PR is queued and slice 2 starts', async () => {
    const s = await codexRun();
    await planned(s.run.id);
    await pollAndAck(s.main.token);
    await buildPasses(s, 1);
    await pollAndAck(s.main.token);
    await demoFailed(s, 1);
    expect((await steps(s.run.id)).map(([t, n]) => [t, n])).toEqual([
      ['build_slice', 1],
      ['record_demo', 1],
      ['record_demo', 1],
    ]);
    expect(await jobsOf('publish_slice', s.run.id)).toEqual([]);
    await pollAndAck(s.main.token);
    await demoFailed(s, 1);
    expect((await sliceOf(s.run.id, 1)).demo).toMatchObject({
      status: 'skipped',
      reason: 'agent_failed',
    });
    expect(await jobsOf('publish_slice', s.run.id)).toEqual([`publish_slice:${s.run.id}:1`]);
    expect((await steps(s.run.id)).at(-1)!.slice(0, 2)).toEqual(['build_slice', 2]);
    const notes = await deps.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, s.user.id), eq(notifications.kind, 'demo_skipped')));
    expect(notes).toHaveLength(1);
    // A late, repeated demo_finished changes nothing.
    await demoFailed(s, 1);
    expect(await steps(s.run.id)).toHaveLength(4);
  });

  it('a demo in the main sandbox has the demo’s 40-minute deadline, not the 20-minute no-progress rule', async () => {
    const s = await codexRun();
    await planned(s.run.id);
    await pollAndAck(s.main.token);
    await buildPasses(s, 1);
    expect((await steps(s.run.id)).at(-1)!.slice(0, 2)).toEqual(['record_demo', 1]);
    // The step and the last slice change are at the test's start.
    await deps.db
      .update(runs)
      .set({ stepStartedAt: TEST_START_TIME, updatedAt: TEST_START_TIME })
      .where(eq(runs.id, s.run.id));
    await deps.db
      .update(slices)
      .set({ updatedAt: TEST_START_TIME })
      .where(eq(slices.runId, s.run.id));
    await deps.db
      .update(tasks)
      .set({ updatedAt: TEST_START_TIME })
      .where(eq(tasks.runId, s.run.id));
    const fresh = () =>
      deps.db
        .update(sandboxes)
        .set({ lastSeenAt: deps.clock.now() })
        .where(eq(sandboxes.id, s.main.sandbox.id));

    deps.clock.set(new Date(TEST_START_TIME.getTime() + 30 * MIN));
    await fresh();
    await checkSteps(deps);
    await checkSandboxes(deps);
    expect((await runOf(s.run.id)).status).toBe('running');

    deps.clock.set(new Date(TEST_START_TIME.getTime() + 41 * MIN));
    await fresh();
    await checkSandboxes(deps);
    expect((await sandboxOf(s.main.sandbox.id)).status).toBe('lost');
    expect((await runOf(s.run.id)).status).toBe('recovering');
  });

  it('a lost main sandbox: recovering, then signing in (sign_in_needed), then the slice builds again in the new one', async () => {
    const s = await codexRun();
    await deps.db
      .update(runs)
      .set({ checkpointRef: `runs/${s.run.id}/checkpoints/1.tar.gz`, checkpointPhase: 'running' })
      .where(eq(runs.id, s.run.id));
    await planned(s.run.id);
    await pollAndAck(s.main.token);
    await send(s.main.token, [{ type: 'slice_state', sliceSeq: 1, state: 'running' }]);

    // The main sandbox goes silent: the watchdog replaces it.
    deps.clock.set(new Date(TEST_START_TIME.getTime() + 30 * MIN));
    await checkSandboxes(deps);
    expect((await runOf(s.run.id)).status).toBe('recovering');
    expect((await sandboxOf(s.main.sandbox.id)).status).toBe('lost');
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
    const spec = deps.fakes.sandboxes.calls
      .filter((c) => c.method === 'create')
      .map((c) => c.args[0] as SandboxSpec)
      .find((c) => c.runId === s.run.id)!;
    expect(spec).toBeDefined();
    const token = spec.env.GX_RUN_TOKEN!;

    const hello = await call(token, 'POST', '/hello', { generation: 2 });
    expect(hello.statusCode, hello.body).toBe(200);
    expect((await runOf(s.run.id)).status).toBe('signing_in');
    const notes = await deps.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, s.user.id), eq(notifications.kind, 'sign_in_needed')));
    expect(notes).toHaveLength(1);
    // Nothing is sent before the sign-in.
    expect(await steps(s.run.id)).toHaveLength(1);

    await send(token, [{ type: 'signed_in' }]);
    expect((await runOf(s.run.id)).status).toBe('running');
    const [gen2] = await deps.db
      .select()
      .from(sandboxes)
      .where(and(eq(sandboxes.runId, s.run.id), eq(sandboxes.generation, 2)));
    expect(await steps(s.run.id)).toEqual([
      ['build_slice', 1, s.main.sandbox.id],
      ['build_slice', 1, gen2!.id],
    ]);
    const status = await getRunStatusForAgent(deps, s.user.id, toApiId('run', s.run.id));
    expect(status.sandboxes).toEqual([{ job: 'main', sliceSeq: null, state: 'running' }]);
  });
});

describe('cancelling a Codex subscription run with slices left to build', () => {
  /** Slice 1 builds in the main sandbox with its task merged; slice 2 waits for it. */
  async function building() {
    const s = await codexRun();
    await deps.db
      .update(runs)
      .set({ checkpointRef: `runs/${s.run.id}/checkpoints/1.tar.gz`, checkpointPhase: 'running' })
      .where(eq(runs.id, s.run.id));
    await planned(s.run.id);
    await pollAndAck(s.main.token);
    await send(s.main.token, [{ type: 'slice_state', sliceSeq: 1, state: 'running' }]);
    await deps.db
      .update(tasks)
      .set({ state: 'merged' })
      .where(and(eq(tasks.runId, s.run.id), eq(tasks.seq, 1)));
    return s;
  }
  const cancel = (s: Run) => cancelRun(deps, s.user.id, toApiId('run', s.run.id));

  it('skips the slice that hadn’t started and ends once the building one reported; a resume reopens both', async () => {
    const s = await building();
    expect((await cancel(s)).status).toBe('opening_prs');
    expect(await sliceOf(s.run.id, 1)).toMatchObject({ state: 'running' });
    expect(await sliceOf(s.run.id, 2)).toMatchObject({
      state: 'skipped',
      failureReason: 'The run was cancelled before the slice started.',
    });

    await send(s.main.token, [
      {
        type: 'slice_finished',
        sliceSeq: 1,
        state: 'failed',
        reason: 'The run stopped before the slice finished.',
        repos: [{ sliceSeq: 1, runRepoId: s.rr.id, bundleKey: null, setupFileAdded: false }],
      },
    ]);
    expect(await runOf(s.run.id)).toMatchObject({
      status: 'cancelled',
      endReason: 'user_cancelled',
    });

    await resumeRun(deps, s.user.id, toApiId('run', s.run.id));
    expect((await sliceOf(s.run.id, 1)).state).toBe('pending');
    expect((await sliceOf(s.run.id, 2)).state).toBe('pending');
  });

  it('with the main sandbox lost: its replacement’s `finished` ends the slice it was building, and the run', async () => {
    const s = await building();
    deps.clock.set(new Date(TEST_START_TIME.getTime() + 30 * MIN));
    await checkSandboxes(deps);
    expect((await runOf(s.run.id)).status).toBe('recovering');
    expect((await cancel(s)).status).toBe('opening_prs');

    const next = await seedSandbox(deps, s.run.id, { generation: 2 });
    const hello = await call(next.token, 'POST', '/hello', { generation: 2 });
    expect(hello.json()).toMatchObject({ cancelRequested: true });
    await send(next.token, [
      {
        type: 'finished',
        outcome: 'partial',
        reason: 'user_cancelled',
        notDone: [],
        repos: [],
        slices: [],
      },
    ]);
    expect((await sliceOf(s.run.id, 1)).state).toBe('failed');
    expect((await sliceOf(s.run.id, 2)).state).toBe('skipped');
    expect(await runOf(s.run.id)).toMatchObject({
      status: 'cancelled',
      endReason: 'user_cancelled',
    });
  });

  it('while a passed slice’s demo records: its PR is queued at once, without the demo', async () => {
    const s = await building();
    await buildPasses(s, 1);
    expect((await steps(s.run.id)).at(-1)!.slice(0, 2)).toEqual(['record_demo', 1]);
    await cancel(s);
    expect((await sliceOf(s.run.id, 1)).demo).toMatchObject({ status: 'skipped' });
    expect((await sliceOf(s.run.id, 2)).state).toBe('skipped');
    expect(await jobsOf('publish_slice', s.run.id)).toHaveLength(1);
  });
});

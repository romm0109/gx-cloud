import {
  notifications,
  runEvents,
  runs,
  sandboxes,
  tasks,
  usageDays,
  type TaskState,
} from '@graph-execution-cloud/db';
import { and, asc, eq, sql } from 'drizzle-orm';
import {
  createTestDeps,
  runJobsUntilIdle,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { isHoursRefunded } from '../../../test/usage.js';
import { checkSandboxes } from '../deadlines/watchdog.js';
import { RECOVERY_FAILED_DETAIL } from './recovery.js';

let deps: TestDeps;

const NOW = new Date('2026-11-20T10:00:00Z');
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000);

beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(() => deps.clock.set(NOW));

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const sandboxesOf = (runId: string) =>
  deps.db
    .select()
    .from(sandboxes)
    .where(eq(sandboxes.runId, runId))
    .orderBy(asc(sandboxes.generation));
const tasksOf = (runId: string) =>
  deps.db
    .select()
    .from(tasks)
    .where(eq(tasks.runId, runId))
    .orderBy(asc(tasks.seq));
const jobsFor = async (name: string, runId: string) =>
  (
    await deps.pool.query<{
      payload: { runId: string; generation: number };
      key: string | null;
    }>(
      `select j.payload, k.key from graphile_worker._private_jobs j
       join graphile_worker._private_tasks t on t.id = j.task_id
       left join graphile_worker.jobs k on k.id = j.id
       where t.identifier = $1 and j.payload->>'runId' = $2`,
      [name, runId],
    )
  ).rows;

/**
 * A running run whose sandbox last reported `silentMinutes` ago, with compute counting since
 * 10 minutes ago, a charge, and tasks in `states`. `provider` is the provider's view of the
 * sandbox (`missing` when it isn't in the memory provider).
 */
async function silentRun(
  opts: {
    silentMinutes?: number;
    provider?: 'running' | 'paused' | 'stopped' | 'missing';
    status?: 'running' | 'paused';
    recoveryCount?: number;
    states?: TaskState[];
  } = {},
) {
  const seeded = await seedRun(deps, { status: 'running' });
  const { sandbox, token } = await seedSandbox(deps, seeded.run.id, {
    status: opts.status ?? 'running',
  });
  await deps.db
    .update(sandboxes)
    .set({
      lastSeenAt: minutesAgo(opts.silentMinutes ?? 3),
      createdAt: minutesAgo(30),
      restarts: opts.recoveryCount ?? 0,
    })
    .where(eq(sandboxes.id, sandbox.id));
  await deps.db
    .update(runs)
    .set({
      computeUsedMs: 60_000,
      computeCountingSince: minutesAgo(10),
      recoveryCount: opts.recoveryCount ?? 0,
    })
    .where(eq(runs.id, seeded.run.id));
  const states = opts.states ?? [
    'merged',
    'running',
    'validating',
    'not_started',
  ];
  if (states.length > 0) {
    await deps.db.insert(tasks).values(
      states.map((state, i) => ({
        runId: seeded.run.id,
        runRepoId: seeded.runRepo.id,
        seq: i + 1,
        engineTaskId: `t${i + 1}`,
        title: `Task ${i + 1}`,
        spec: 'Do it',
        state,
        provider: 'claude',
        activity: state === 'running' ? 'Writing code' : null,
        startedAt: state === 'not_started' ? null : minutesAgo(8),
      })),
    );
  }
  const provider = opts.provider ?? 'missing';
  if (provider !== 'missing') {
    deps.fakes.sandboxes.sandboxes.set(sandbox.providerSandboxId!, {
      providerId: sandbox.providerSandboxId!,
      state: provider,
      spec: {
        runId: seeded.run.id,
        generation: 1,
        env: {},
        allowOut: [],
        maxLifetimeSeconds: 1,
        resources: { cpu: 2048, memoryMb: 4096, diskGb: 20 },
      },
    });
  }
  return { ...seeded, sandbox, token };
}

describe('the watchdog on the main sandbox', () => {
  it('recovers a run whose silent sandbox the provider reports missing', async () => {
    const { run } = await silentRun({ provider: 'missing' });

    await checkSandboxes(deps);

    const r = await runOf(run.id);
    expect(r.status).toBe('recovering');
    expect(r.recoveryCount).toBe(1);
    // Counted only up to the last report (3 minutes ago): 10 − 3 = 7 minutes more.
    expect(r.computeUsedMs).toBe(60_000 + 7 * 60_000);
    expect(r.computeCountingSince).toBeNull();
    // The day's hours hold the same 7 minutes, not the time up to now.
    expect(
      await deps.db
        .select({ day: usageDays.day, ms: usageDays.ms })
        .from(usageDays)
        .where(eq(usageDays.runId, run.id)),
    ).toEqual([{ day: '2026-11-20', ms: 7 * 60_000 }]);
    const [old] = await sandboxesOf(run.id);
    expect(old!.status).toBe('lost');
    expect(
      (await jobsFor('create_sandbox', run.id)).map((j) => [
        j.payload.generation,
        j.key,
      ]),
    ).toEqual([[2, `create_sandbox:${run.id}:2`]]);
    expect(
      (await jobsFor('destroy_sandbox', run.id)).map(
        (j) => j.payload.generation,
      ),
    ).toEqual([1]);

    const ts = await tasksOf(run.id);
    expect(
      ts.map((t) => [
        t.engineTaskId,
        t.state,
        t.attempt,
        t.activity,
        t.startedAt === null,
      ]),
    ).toEqual([
      ['t1', 'merged', 1, null, false],
      ['t2', 'not_started', 2, null, true],
      ['t3', 'not_started', 2, null, true],
      ['t4', 'not_started', 1, null, true],
    ]);

    const [ev] = await deps.db
      .select()
      .from(runEvents)
      .where(
        and(
          eq(runEvents.runId, run.id),
          eq(runEvents.type, 'run.status'),
          sql`${runEvents.data}->>'to' = 'recovering'`,
        ),
      );
    expect(ev!.data).toMatchObject({
      from: 'running',
      to: 'recovering',
      resumeStatus: 'running',
      reason: 'sandbox_lost',
    });

    // Running the check again changes nothing.
    await checkSandboxes(deps);
    expect((await runOf(run.id)).recoveryCount).toBe(1);
    expect(await jobsFor('create_sandbox', run.id)).toHaveLength(1);

    // The jobs destroy the old sandbox and create generation 2 with a new token.
    await runJobsUntilIdle(deps);
    const rows = await sandboxesOf(run.id);
    expect(rows.map((s) => [s.generation, s.status])).toEqual([
      [1, 'destroyed'],
      [2, 'creating'],
    ]);
    expect(rows[1]!.runTokenHash.equals(rows[0]!.runTokenHash)).toBe(false);
    // No refund for a recovery.
    expect(await isHoursRefunded(deps, run.id)).toBe(false);
  });

  it('recovers a stopped sandbox too', async () => {
    const { run } = await silentRun({ provider: 'stopped' });
    await checkSandboxes(deps);
    expect((await runOf(run.id)).status).toBe('recovering');
  });

  it('ends the run failed and refunded on the third failure', async () => {
    const { run, user } = await silentRun({
      provider: 'missing',
      recoveryCount: 2,
    });

    await checkSandboxes(deps);

    const r = await runOf(run.id);
    expect(r.status).toBe('failed');
    expect(r.endReason).toBe('internal_error');
    expect(r.endDetail).toBe(
      `Failed: this was our fault. You weren't charged. ${RECOVERY_FAILED_DETAIL}`,
    );
    expect(r.recoveryCount).toBe(2);
    expect(r.computeUsedMs).toBe(60_000 + 7 * 60_000);
    expect(
      await deps.db
        .select({ ms: usageDays.ms, reason: usageDays.refundReason })
        .from(usageDays)
        .where(eq(usageDays.runId, run.id)),
    ).toEqual([{ ms: 7 * 60_000, reason: 'internal_error' }]);
    expect(await isHoursRefunded(deps, run.id)).toBe(true);
    const notes = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, user.id));
    expect(notes.map((n) => n.kind)).toEqual(['run_failed']);
    expect(await jobsFor('create_sandbox', run.id)).toEqual([]);
    const [old] = await sandboxesOf(run.id);
    expect(old!.status).toBe('lost');
  });

  it('on the last failure too, sets back a merge the checkpoint lacks, so a continuation runs it again', async () => {
    const { run } = await silentRun({
      provider: 'missing',
      recoveryCount: 2,
      states: ['merged', 'merged'],
    });
    await deps.db
      .update(runs)
      .set({
        checkpointRef: `runs/${run.id}/checkpoint.tar.gz`,
        checkpointMergedTaskIds: ['t1'],
      })
      .where(eq(runs.id, run.id));

    await checkSandboxes(deps);

    expect((await runOf(run.id)).status).toBe('failed');
    expect(
      (await tasksOf(run.id)).map((t) => [t.engineTaskId, t.state, t.attempt]),
    ).toEqual([
      ['t1', 'merged', 1],
      ['t2', 'not_started', 2],
    ]);
  });

  it('leaves merged tasks alone when the checkpoint didn’t record its merges (an older runner)', async () => {
    const { run } = await silentRun({
      provider: 'missing',
      states: ['merged'],
    });
    await deps.db
      .update(runs)
      .set({ checkpointRef: `runs/${run.id}/checkpoint.tar.gz` })
      .where(eq(runs.id, run.id));

    await checkSandboxes(deps);

    expect((await tasksOf(run.id)).map((t) => t.state)).toEqual(['merged']);
  });

  it('ignores a paused sandbox and one that reported recently', async () => {
    const paused = await silentRun({
      provider: 'paused',
      status: 'paused',
      silentMinutes: 60,
    });
    const recent = await silentRun({ provider: 'running', silentMinutes: 1 });
    const missingButRecent = await silentRun({
      provider: 'missing',
      silentMinutes: 1,
    });
    await checkSandboxes(deps);
    for (const s of [paused, recent, missingButRecent]) {
      expect((await runOf(s.run.id)).status).toBe('running');
      expect(
        deps.fakes.sandboxes.calls.some(
          (c) =>
            c.method === 'state' && c.args[0] === s.sandbox.providerSandboxId,
        ),
      ).toBe(false);
    }
  });

  it('leaves a running sandbox silent for less than 2 minutes, replaces one silent for longer', async () => {
    const soon = await silentRun({ provider: 'running', silentMinutes: 1.5 });
    const long = await silentRun({ provider: 'running', silentMinutes: 3 });
    await checkSandboxes(deps);
    expect((await runOf(soon.run.id)).status).toBe('running');
    const r = await runOf(long.run.id);
    expect(r.status).toBe('recovering');
    const evs = await deps.db
      .select()
      .from(runEvents)
      .where(
        and(
          eq(runEvents.runId, long.run.id),
          eq(runEvents.type, 'sandbox.lost'),
        ),
      );
    expect(evs[0]!.data).toMatchObject({ reason: 'sandbox_unresponsive' });
    await runJobsUntilIdle(deps);
    expect(
      deps.fakes.sandboxes.sandboxes.has(long.sandbox.providerSandboxId!),
    ).toBe(false);
  });

  it('marks the row paused when the provider says it is paused', async () => {
    const { run, sandbox } = await silentRun({
      provider: 'paused',
      status: 'running',
    });
    await checkSandboxes(deps);
    expect((await runOf(run.id)).status).toBe('running');
    const [row] = await deps.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.id, sandbox.id));
    expect(row!.status).toBe('paused');
  });

  it('recovers a sandbox that never said hello within the boot timeout', async () => {
    const seeded = await seedRun(deps, { status: 'starting' });
    const { sandbox } = await seedSandbox(deps, seeded.run.id);
    await deps.db
      .update(sandboxes)
      .set({ createdAt: minutesAgo(4) })
      .where(eq(sandboxes.id, sandbox.id));
    await checkSandboxes(deps);
    expect((await runOf(seeded.run.id)).status).toBe('starting');

    await deps.db
      .update(sandboxes)
      .set({ createdAt: minutesAgo(6) })
      .where(eq(sandboxes.id, sandbox.id));
    await checkSandboxes(deps);
    const r = await runOf(seeded.run.id);
    expect(r.status).toBe('recovering');
    expect(r.recoveryCount).toBe(1);
  });

  it('counts a new generation that never comes up as a failed recovery', async () => {
    const { run } = await silentRun({ provider: 'missing', recoveryCount: 1 });
    await checkSandboxes(deps);
    await runJobsUntilIdle(deps);
    expect((await runOf(run.id)).recoveryCount).toBe(2);
    const [, gen2] = await sandboxesOf(run.id);
    await deps.db
      .update(sandboxes)
      .set({ createdAt: minutesAgo(6) })
      .where(eq(sandboxes.id, gen2!.id));
    deps.fakes.sandboxes.lose(gen2!.providerSandboxId!);

    await checkSandboxes(deps);
    const r = await runOf(run.id);
    expect(r.status).toBe('failed');
    expect(r.endReason).toBe('internal_error');
  });
});

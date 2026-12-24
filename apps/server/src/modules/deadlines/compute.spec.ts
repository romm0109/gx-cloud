import {
  notifications,
  runnerCommands,
  runs,
  slices,
  usageDays,
  users,
  withTx,
} from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import { deadlineRun } from '../../../test/deadlines.js';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedGrant } from '../../../test/usage.js';
import { syncSliceCounting } from '../runs/compute.js';
import { insertSandboxRow } from '../sandboxes/jobs.js';
import { compute, formatCompute } from './compute.js';
import { checkDeadlines } from './service.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));
afterEach(() => deps.clock.set(TEST_START_TIME));

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (min: number) => new Date(TEST_START_TIME.getTime() + min * MIN);
const runRow = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const stopsOf = async (runId: string) =>
  (
    await deps.db
      .select()
      .from(runnerCommands)
      .where(eq(runnerCommands.runId, runId))
  ).map((c) => ({ type: c.type, payload: c.payload, sandboxId: c.sandboxId }));
const notesOf = async (userId: string, kind: 'low_balance' | 'no_balance') =>
  deps.db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.userId, userId),
        eq(notifications.kind, kind),
      ),
    );

/**
 * A Free user (8 h a day) with two running runs, A and B (B newer), each counting since
 * `sinceMin` minutes from TEST_START_TIME. Codex subscription runs: each builds in its main
 * sandbox, which gets the hard stop. Neither has hours recorded yet: `deadlineRun`'s seeded
 * hour is removed so the day's total is only what the two runs count.
 */
async function userWithTwoRuns(sinceMin: number) {
  const r = await deadlineRun(deps, 'running');
  await deps.db.delete(usageDays).where(eq(usageDays.runId, r.run.id));
  const codex = {
    accessMode: 'subscription' as const,
    provider: 'codex' as const,
    computeCountingSince: at(sinceMin),
  };
  await deps.db
    .update(runs)
    .set({ ...codex, title: 'A' })
    .where(eq(runs.id, r.run.id));
  const [b] = await deps.db
    .insert(runs)
    .values({
      userId: r.user.id,
      title: 'B',
      prdText: r.run.prdText,
      autonomy: r.run.autonomy,
      taskApproval: r.run.taskApproval,
      strongModel: r.run.strongModel,
      lightModel: r.run.lightModel,
      limits: r.run.limits,
      status: 'running',
      ...codex,
    })
    .returning();
  return { user: r.user, a: r.run, b: b! };
}

describe('formatCompute', () => {
  it('writes hours and minutes', () => {
    expect(formatCompute(96 * MIN)).toBe('1 h 36 min');
    expect(formatCompute(120 * MIN)).toBe('2 h');
    expect(formatCompute(45 * MIN + 30_000)).toBe('45 min');
  });
});

describe('the hour balance watchdog', () => {
  it('returns only users with a counting run from due', async () => {
    const counting = await userWithTwoRuns(-10);
    const idle = await deadlineRun(deps, 'running');
    const due = await compute.due(deps.db, at(0));
    expect(due).toContain(counting.user.id);
    expect(due.filter((id) => id === counting.user.id)).toHaveLength(1);
    expect(due).not.toContain(idle.user.id);
  });

  it('sends one low_balance under 1 h left, not again on the next round', async () => {
    // Granted 8 h; the two runs count 3 h 40 min each: 7 h 20 min used, 40 min left.
    const { user, a } = await userWithTwoRuns(-220);
    await seedGrant(deps, user.id, 8 * HOUR);
    // 4 h in total, 1 h 20 min each: 2 h 40 min used, plenty left: nothing yet.
    deps.clock.set(at(-140));
    await checkDeadlines(deps);
    expect(await notesOf(user.id, 'low_balance')).toHaveLength(0);

    deps.clock.set(TEST_START_TIME);
    await checkDeadlines(deps);
    await checkDeadlines(deps);
    const sent = await notesOf(user.id, 'low_balance');
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      text: 'You have 40 min of working time left. Need more hours? Email graphexecution@gmail.com.',
      href: '/usage',
    });
    expect(sent[0]!.dedupeKey).toMatch(new RegExp(`^low_balance:${user.id}:`));
    expect((await runRow(a.id)).computeCountingSince).not.toBeNull();
  });

  it('at 0 stops every counting run of the user: out_of_hours, counting stopped, one no_balance per run, no hard_stop', async () => {
    const { user, a, b } = await userWithTwoRuns(-240);
    await seedGrant(deps, user.id, 8 * HOUR);
    await checkDeadlines(deps);
    for (const run of [a, b]) {
      const row = await runRow(run.id);
      expect(row.computeCountingSince).toBeNull();
      expect(row.cancelRequestedAt).not.toBeNull();
      expect(row).toMatchObject({ status: 'cancelled', endReason: 'out_of_hours' });
      expect(await stopsOf(run.id)).toEqual(
        (await stopsOf(run.id)).filter((c) => c.type !== 'hard_stop'),
      );
    }
    const notes = await notesOf(user.id, 'no_balance');
    // One per latest grant and user (the dedupe key), naming the first stopped run.
    expect(notes).toHaveLength(1);
    expect(
      (
        await deps.db
          .select({ runId: usageDays.runId, ms: usageDays.ms })
          .from(usageDays)
          .where(eq(usageDays.userId, user.id))
      ).every((r) => r.ms === 240 * MIN),
    ).toBe(true);
  });

  /**
   * A running run with nothing left in its user's balance and a slice in `state` in a live slice
   * sandbox, as after planning or an answer while another run used the hours up.
   */
  async function startedWithNothingLeft(state: 'running' | 'passed') {
    const { run, user } = await deadlineRun(deps, 'running');
    await seedGrant(deps, user.id, HOUR); // `deadlineRun` recorded an hour: 0 left.
    const [slice] = await deps.db
      .insert(slices)
      .values({ runId: run.id, seq: 1, title: 'S1', summary: 'slice 1', state })
      .returning();
    await withTx(deps.db, async (tx) => {
      await insertSandboxRow(tx, deps, {
        runId: run.id,
        generation: 1,
        job: 'slice',
        sliceId: slice!.id,
      });
      await syncSliceCounting(tx, run.id, deps.clock.now());
    });
    expect((await runRow(run.id)).computeCountingSince).toBeNull();
    return { run, user };
  }

  it('stops a run that began building with nothing left, though it never counted', async () => {
    const { run, user } = await startedWithNothingLeft('running');
    await checkDeadlines(deps);
    expect(await runRow(run.id)).toMatchObject({
      status: 'cancelled',
      endReason: 'out_of_hours',
    });
    expect(await notesOf(user.id, 'no_balance')).toHaveLength(1);
  });

  it('with nothing left, leaves alone a run that builds nothing or waits for the AI provider', async () => {
    const built = await startedWithNothingLeft('passed');
    const waiting = await startedWithNothingLeft('running');
    await deps.db
      .update(runs)
      .set({ waitingForAiSince: at(0) })
      .where(eq(runs.id, waiting.run.id));
    await checkDeadlines(deps);
    expect((await runRow(built.run.id)).status).toBe('running');
    expect((await runRow(waiting.run.id)).status).toBe('running');
  });

  it('does nothing for an internal user', async () => {
    const { user, a } = await userWithTwoRuns(-240);
    await seedGrant(deps, user.id, 1 * HOUR);
    await deps.db.update(users).set({ plan: 'internal' }).where(eq(users.id, user.id));
    await checkDeadlines(deps);
    expect((await runRow(a.id)).computeCountingSince).not.toBeNull();
    expect(await notesOf(user.id, 'low_balance')).toHaveLength(0);
    expect(await notesOf(user.id, 'no_balance')).toHaveLength(0);
  });

  it('does nothing for a user that is gone', async () => {
    await expect(
      compute.handle(deps, '00000000-0000-0000-0000-000000000000', at(0)),
    ).resolves.toBeUndefined();
  });
});

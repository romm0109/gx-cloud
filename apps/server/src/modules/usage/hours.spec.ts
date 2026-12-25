import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runs, slices, usageDays, withTx } from '@graph-execution-cloud/db';
import { asc, eq } from 'drizzle-orm';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { seedSlicedRun, type SliceDef } from '../../../test/sliced-run.js';
import { computeUsedMs, startCounting, syncSliceCounting } from '../runs/compute.js';
import { endRun } from '../runs/service.js';
import { moveRun } from '../runs/state.js';
import { activeRunUsage, recordStretch } from './hours.js';
import { refundHours } from './service.js';

let deps: TestDeps;
let tmp: string;
beforeAll(async () => {
  deps = await createTestDeps();
  tmp = mkdtempSync(join(tmpdir(), 'gx-hours-spec-'));
});
afterAll(async () => {
  await deps?.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const MIN = 60_000;
const HOUR = 60 * MIN;
const at = (iso: string) => new Date(iso);
const later = (ms: number) => new Date(TEST_START_TIME.getTime() + ms);

const rowsOf = (runId: string) =>
  deps.db
    .select({
      day: usageDays.day,
      ms: usageDays.ms,
      refundReason: usageDays.refundReason,
      refundedAt: usageDays.refundedAt,
    })
    .from(usageDays)
    .where(eq(usageDays.runId, runId))
    .orderBy(asc(usageDays.day));

/** Another run of the same user as `run`, in `status`. */
async function siblingRun(
  run: typeof runs.$inferSelect,
  patch: Partial<typeof runs.$inferInsert> = {},
) {
  const { id: _id, createdAt: _c, updatedAt: _u, idempotencyKey: _k, ...rest } = run;
  const [row] = await deps.db
    .insert(runs)
    .values({ ...rest, title: `${run.title} 2`, ...patch })
    .returning();
  return row!;
}

describe('recordStretch', () => {
  it('splits a stretch at midnight UTC and adds a later one to the day’s row', async () => {
    const { run } = await seedRun(deps, { status: 'running' });
    const ids = { userId: run.userId, runId: run.id };
    await withTx(deps.db, (tx) =>
      recordStretch(tx, ids, at('2026-11-19T23:30:00Z'), at('2026-11-20T00:30:00Z')),
    );
    expect((await rowsOf(run.id)).map((r) => [r.day, r.ms])).toEqual([
      ['2026-11-19', 30 * MIN],
      ['2026-11-20', 30 * MIN],
    ]);
    await withTx(deps.db, (tx) =>
      recordStretch(tx, ids, at('2026-11-20T02:00:00Z'), at('2026-11-20T02:10:00Z')),
    );
    // An empty or backwards stretch changes nothing.
    await withTx(deps.db, (tx) =>
      recordStretch(tx, ids, at('2026-11-20T03:00:00Z'), at('2026-11-20T03:00:00Z')),
    );
    expect((await rowsOf(run.id)).map((r) => [r.day, r.ms])).toEqual([
      ['2026-11-19', 30 * MIN],
      ['2026-11-20', 40 * MIN],
    ]);
  });

  it('writes a refunded run’s new rows refunded', async () => {
    const { run } = await seedRun(deps, { status: 'running' });
    const ids = { userId: run.userId, runId: run.id };
    await withTx(deps.db, (tx) =>
      recordStretch(tx, ids, at('2026-11-19T10:00:00Z'), at('2026-11-19T11:00:00Z')),
    );
    const refundedAt = at('2026-11-19T11:00:00Z');
    await withTx(deps.db, (tx) => refundHours(tx, run, 'internal_error', refundedAt));
    await withTx(deps.db, (tx) =>
      recordStretch(tx, ids, at('2026-11-19T23:00:00Z'), at('2026-11-20T01:00:00Z')),
    );
    expect(await rowsOf(run.id)).toEqual([
      { day: '2026-11-19', ms: 2 * HOUR, refundReason: 'internal_error', refundedAt },
      { day: '2026-11-20', ms: HOUR, refundReason: 'internal_error', refundedAt },
    ]);
  });
});

/** The working time of the run up to `now`. */
const usedAt = async (runId: string, now: Date) => {
  const [run] = await deps.db.select().from(runs).where(eq(runs.id, runId));
  return computeUsedMs(run!, now);
};

describe('the hours used', () => {
  it('gives each active run its own time', async () => {
    const { run, user } = await seedRun(deps, { status: 'running' });
    const since = new Date(TEST_START_TIME.getTime() - HOUR);
    await deps.db.update(runs).set({ computeCountingSince: since }).where(eq(runs.id, run.id));
    await siblingRun(run, { computeCountingSince: since });
    const active = await activeRunUsage(deps, user.id);
    expect(active.map((r) => r.usedMs)).toEqual([HOUR, HOUR]);
  });

  it('adds nothing while a run waits for an answer', async () => {
    const { run } = await seedRun(deps, { status: 'running' });
    await withTx(deps.db, (tx) => startCounting(tx, run.id, TEST_START_TIME));
    await withTx(deps.db, (tx) =>
      moveRun(tx, run.id, 'waiting_for_you', {}, { logger: deps.logger, now: TEST_START_TIME }),
    );
    expect(await usedAt(run.id, later(3 * HOUR))).toBe(0);
    expect(await rowsOf(run.id)).toEqual([]);
  });

  it('counts a sliced run with 2 slices building for an hour as 1 hour', async () => {
    const building: SliceDef[] = [1, 2].map((seq) => ({
      seq,
      title: `Slice ${seq}`,
      state: 'running',
      parent: null,
      tasks: [{ title: `Task ${seq}`, state: 'running' }],
    }));
    const s = await seedSlicedRun(deps, tmp, { slices: building, status: 'running' });
    for (const seq of [1, 2])
      await seedSandbox(deps, s.run.id, {
        job: 'slice',
        sliceId: s.ids.get(seq)!,
        status: 'running',
      });
    await withTx(deps.db, (tx) => syncSliceCounting(tx, s.run.id, TEST_START_TIME));
    await withTx(deps.db, (tx) => syncSliceCounting(tx, s.run.id, later(MIN)));
    expect(await usedAt(s.run.id, later(HOUR))).toBe(HOUR);

    await deps.db.update(slices).set({ state: 'passed' }).where(eq(slices.runId, s.run.id));
    await withTx(deps.db, (tx) => syncSliceCounting(tx, s.run.id, later(HOUR)));
    expect((await rowsOf(s.run.id)).map((r) => r.ms)).toEqual([HOUR]);
    expect(await usedAt(s.run.id, later(2 * HOUR))).toBe(HOUR);
  });
});

describe('refundHours', () => {
  it('gives a failed run’s hours back, once', async () => {
    const { run } = await seedRun(deps, { status: 'running' });
    await withTx(deps.db, (tx) => startCounting(tx, run.id, TEST_START_TIME));
    deps.clock.set(later(HOUR));
    expect(await usedAt(run.id, later(HOUR))).toBe(HOUR);

    await withTx(deps.db, (tx) =>
      endRun(tx, deps, run.id, { status: 'failed', endReason: 'internal_error' }),
    );
    expect(await rowsOf(run.id)).toEqual([
      {
        day: '2026-11-19',
        ms: HOUR,
        refundReason: 'internal_error',
        refundedAt: later(HOUR),
      },
    ]);
    const [r] = await deps.db.select().from(runs).where(eq(runs.id, run.id));
    expect(r!.hoursRefundedAt).toEqual(later(HOUR));

    expect(
      await withTx(deps.db, (tx) => refundHours(tx, run, 'other', later(2 * HOUR))),
    ).toBe(false);
    expect((await rowsOf(run.id))[0]).toMatchObject({
      refundReason: 'internal_error',
      refundedAt: later(HOUR),
    });
  });

  it('marks a run without rows refunded once', async () => {
    const { run } = await seedRun(deps, { status: 'running' });
    expect(
      await withTx(deps.db, (tx) => refundHours(tx, run, 'internal_error', TEST_START_TIME)),
    ).toBe(true);
    expect(
      await withTx(deps.db, (tx) => refundHours(tx, run, 'internal_error', TEST_START_TIME)),
    ).toBe(false);
    expect(await rowsOf(run.id)).toEqual([]);
  });
});

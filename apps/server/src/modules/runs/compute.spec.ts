import {
  runEvents,
  runs,
  usageDays,
  withTx,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
import { computeUsedMs, startCounting, stopCounting } from './compute.js';
import { moveRun } from './state.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});

const MIN = 60_000;
const at = (min: number) => new Date(TEST_START_TIME.getTime() + min * MIN);
const runRow = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const computeEvents = async (id: string) =>
  (await deps.db.select().from(runEvents).where(eq(runEvents.runId, id)))
    .filter((e) => e.type.startsWith('compute.'))
    .map((e) => e.type);

describe('computeUsedMs', () => {
  it('adds the stretch counting now to what was used', () => {
    expect(
      computeUsedMs(
        { computeUsedMs: 5 * MIN, computeCountingSince: null },
        at(10),
      ),
    ).toBe(5 * MIN);
    expect(
      computeUsedMs(
        { computeUsedMs: 5 * MIN, computeCountingSince: at(2) },
        at(10),
      ),
    ).toBe(13 * MIN);
    // A clock behind `since` never counts backwards.
    expect(
      computeUsedMs(
        { computeUsedMs: 5 * MIN, computeCountingSince: at(12) },
        at(10),
      ),
    ).toBe(5 * MIN);
  });
});

describe('startCounting and stopCounting', () => {
  it('counts the stretches between start and stop', async () => {
    const { run } = await seedRun(deps, { status: 'running' });
    await withTx(deps.db, (tx) => startCounting(tx, run.id, at(0)));
    await withTx(deps.db, (tx) => stopCounting(tx, run.id, at(30)));
    expect(await runRow(run.id)).toMatchObject({
      computeUsedMs: 30 * MIN,
      computeCountingSince: null,
    });
    await withTx(deps.db, (tx) => startCounting(tx, run.id, at(40)));
    await withTx(deps.db, (tx) => stopCounting(tx, run.id, at(45)));
    expect((await runRow(run.id)).computeUsedMs).toBe(35 * MIN);
    // Each stretch is added to the run's row of the day.
    expect(
      await deps.db
        .select({ userId: usageDays.userId, day: usageDays.day, ms: usageDays.ms })
        .from(usageDays)
        .where(eq(usageDays.runId, run.id)),
    ).toEqual([{ userId: run.userId, day: '2026-11-19', ms: 35 * MIN }]);
    expect(await computeEvents(run.id)).toEqual([
      'compute.resumed',
      'compute.paused',
      'compute.resumed',
      'compute.paused',
    ]);
  });

  it('keeps the first since when started twice', async () => {
    const { run } = await seedRun(deps, { status: 'running' });
    expect(
      await withTx(deps.db, (tx) => startCounting(tx, run.id, at(0))),
    ).toBe(true);
    expect(
      await withTx(deps.db, (tx) => startCounting(tx, run.id, at(5))),
    ).toBe(false);
    expect((await runRow(run.id)).computeCountingSince).toEqual(at(0));
    expect(await computeEvents(run.id)).toEqual(['compute.resumed']);
  });

  it('does nothing when stopped while not counting', async () => {
    const { run } = await seedRun(deps, { status: 'running' });
    expect(await withTx(deps.db, (tx) => stopCounting(tx, run.id, at(5)))).toBe(
      false,
    );
    expect(await runRow(run.id)).toMatchObject({
      computeUsedMs: 0,
      computeCountingSince: null,
    });
    expect(await computeEvents(run.id)).toEqual([]);
  });
});

describe('moveRun', () => {
  it('starts counting on running and stops when the run leaves it', async () => {
    // A Codex subscription run builds in its main sandbox: it counts while `running`.
    const { run } = await seedRun(deps, {
      status: 'starting',
      accessMode: 'subscription',
      provider: 'codex',
    });
    const move = (to: Parameters<typeof moveRun>[2], min: number) =>
      withTx(deps.db, (tx) =>
        moveRun(tx, run.id, to, {}, { logger: deps.logger, now: at(min) }),
      );
    await move('setting_up', 0);
    await move('planning', 1);
    expect((await runRow(run.id)).computeCountingSince).toBeNull();
    await move('running', 3);
    expect((await runRow(run.id)).computeCountingSince).toEqual(at(3));
    await move('waiting_for_you', 10);
    expect(await runRow(run.id)).toMatchObject({
      computeUsedMs: 7 * MIN,
      computeCountingSince: null,
    });
  });
});

import { runs, slices } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedFullRun } from '../../../test/purge-fixtures.js';
import { deleteCheckpointJob, deleteEndedCheckpoints } from './checkpoints.js';

let deps: TestDeps;
const DAY = 24 * 3600 * 1000;

beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const daysAgo = (d: number) => new Date(deps.clock.now().getTime() - d * DAY);

/** A cancelled run ended `days` ago with `endReason`, with a run and a slice checkpoint in the store. */
async function cancelledRun(
  endReason: 'user_cancelled' | 'ai_unavailable' | 'out_of_hours',
  days: number,
) {
  const r = await seedFullRun(deps, { status: 'cancelled', endedAt: daysAgo(days) });
  await deps.db.update(runs).set({ endReason }).where(eq(runs.id, r.run.id));
  const runKey = `runs/${r.run.id}/checkpoint.tar.gz`;
  const sliceKey = `runs/${r.run.id}/slices/1/checkpoint.tar.gz`;
  await deps.store.put(runKey, Buffer.from('tar'));
  await deps.store.put(sliceKey, Buffer.from('tar'));
  const [slice] = await deps.db
    .insert(slices)
    .values({ runId: r.run.id, seq: 1, title: 'S1', summary: 's', checkpointRef: sliceKey })
    .returning();
  return { runId: r.run.id, sliceId: slice!.id, runKey, sliceKey };
}

type Seeded = Awaited<ReturnType<typeof cancelledRun>>;

const kept = async (s: Seeded) => {
  const [run] = await deps.db.select().from(runs).where(eq(runs.id, s.runId));
  const [slice] = await deps.db.select().from(slices).where(eq(slices.id, s.sliceId));
  return {
    run: run!.checkpointRef === s.runKey && (await deps.store.get(s.runKey)) !== null,
    slice: slice!.checkpointRef === s.sliceKey && (await deps.store.get(s.sliceKey)) !== null,
  };
};

describe.each(['user_cancelled', 'ai_unavailable'] as const)(
  'the checkpoints of a run cancelled with %s',
  (endReason) => {
    it('survive delete_checkpoint at its end', async () => {
      const s = await cancelledRun(endReason, 0);
      await deleteCheckpointJob({ runId: s.runId }, deps);
      expect(await kept(s)).toEqual({ run: true, slice: true });
    });

    it('survive the sweep before 7 days and go after', async () => {
      const fresh = await cancelledRun(endReason, 6);
      const stale = await cancelledRun(endReason, 8);
      await deleteEndedCheckpoints(deps);
      expect(await kept(fresh)).toEqual({ run: true, slice: true });
      expect(await kept(stale)).toEqual({ run: false, slice: false });

      // A day later the fresh one is past the window too.
      deps.clock.advance(2 * DAY);
      await deleteEndedCheckpoints(deps);
      expect(await kept(fresh)).toEqual({ run: false, slice: false });
    });
  },
);

describe('the checkpoints of a run cancelled with out_of_hours', () => {
  it('survive day 8 and go after day 30', async () => {
    const day8 = await cancelledRun('out_of_hours', 8);
    const day29 = await cancelledRun('out_of_hours', 29);
    const day31 = await cancelledRun('out_of_hours', 31);
    await deleteEndedCheckpoints(deps);
    expect(await kept(day8)).toEqual({ run: true, slice: true });
    expect(await kept(day29)).toEqual({ run: true, slice: true });
    expect(await kept(day31)).toEqual({ run: false, slice: false });

    deps.clock.advance(2 * DAY);
    await deleteEndedCheckpoints(deps);
    expect(await kept(day29)).toEqual({ run: false, slice: false });
  });
});

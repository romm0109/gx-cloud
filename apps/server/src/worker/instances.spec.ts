import { workerInstances } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../test/helpers.js';
import { freeDeadWorkerLocks, registerWorkers } from './instances.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(async () => {
  deps.clock.set(TEST_START_TIME);
  await deps.db.delete(workerInstances);
});

const MIN = 60_000;
let n = 0;

/** A queued job locked by `workerId`, as a worker in the middle of it leaves it. Returns its key. */
async function lockedJob(workerId: string): Promise<string> {
  const key = `instances-spec:${++n}`;
  await deps.jobs.add(
    deps.db,
    'publish_slice',
    { runId: 'r', sliceId: 's' },
    { jobKey: key },
  );
  await deps.pool.query(
    `update graphile_worker._private_jobs set locked_by = $2, locked_at = now() where key = $1`,
    [key, workerId],
  );
  return key;
}
const lockOf = async (key: string) =>
  (
    await deps.pool.query<{ locked_by: string | null; locked_at: Date | null }>(
      `select locked_by, locked_at from graphile_worker._private_jobs where key = $1`,
      [key],
    )
  ).rows[0]!;
const instance = async (workerId: string, heartbeatAgoMs: number) => {
  const at = new Date(deps.clock.now().getTime() - heartbeatAgoMs);
  await deps.db
    .insert(workerInstances)
    .values({ workerId, startedAt: at, heartbeatAt: at });
};
const instanceIds = async () =>
  (await deps.db.select().from(workerInstances)).map((r) => r.workerId).sort();

describe('freeDeadWorkerLocks', () => {
  it("frees a dead worker's locks and leaves live and own workers alone", async () => {
    await instance('dead', 3 * MIN);
    await instance('alive', 30_000);
    await instance('own', 3 * MIN);
    const dead = await lockedJob('dead');
    const alive = await lockedJob('alive');
    const own = await lockedJob('own');
    const info = vi.spyOn(deps.logger, 'info');

    expect(await freeDeadWorkerLocks(deps, ['own'])).toEqual(['dead']);

    expect(await lockOf(dead)).toEqual({ locked_by: null, locked_at: null });
    expect((await lockOf(alive)).locked_by).toBe('alive');
    expect((await lockOf(own)).locked_by).toBe('own');
    expect(await instanceIds()).toEqual(['alive', 'own']);
    const lines = info.mock.calls.filter(
      ([, msg]) => msg === 'freed the job locks of dead workers',
    );
    expect(lines).toEqual([
      [{ workerIds: ['dead'] }, 'freed the job locks of dead workers'],
    ]);
    info.mockRestore();
  });

  it('does nothing when every worker is alive', async () => {
    await instance('alive', MIN);
    const info = vi.spyOn(deps.logger, 'info');
    expect(await freeDeadWorkerLocks(deps, [])).toEqual([]);
    expect(info).not.toHaveBeenCalled();
    info.mockRestore();
    expect(await instanceIds()).toEqual(['alive']);
  });
});

describe('registerWorkers', () => {
  it('upserts a row per worker, beats every 30 s and deletes them on stop', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    try {
      const ids = new Set(['w1', 'w2']);
      const reg = await registerWorkers(deps, ids);
      const rows = await deps.db.select().from(workerInstances);
      expect(rows.map((r) => [r.workerId, r.startedAt, r.heartbeatAt])).toEqual(
        expect.arrayContaining([
          ['w1', TEST_START_TIME, TEST_START_TIME],
          ['w2', TEST_START_TIME, TEST_START_TIME],
        ]),
      );

      deps.clock.advance(MIN);
      ids.add('w3');
      vi.advanceTimersByTime(30_000);
      await vi.waitFor(async () => {
        const [w1] = await deps.db
          .select()
          .from(workerInstances)
          .where(eq(workerInstances.workerId, 'w1'));
        expect(w1!.heartbeatAt).toEqual(deps.clock.now());
        expect(w1!.startedAt).toEqual(TEST_START_TIME);
        expect(await instanceIds()).toEqual(['w1', 'w2', 'w3']);
      });
      // Its own workers are never freed, even with an old heartbeat.
      deps.clock.advance(10 * MIN);
      expect(await freeDeadWorkerLocks(deps)).toEqual([]);

      await reg.stop();
      expect(await instanceIds()).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

import { runs, sandboxes, usageDays, withTx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { deadlineRun } from '../../../test/deadlines.js';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { insertSandboxRow } from '../sandboxes/jobs.js';
import { skipDowntime } from './downtime.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const MIN = 60_000;
const ago = (min: number) => new Date(TEST_START_TIME.getTime() - min * MIN);
const runRow = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;

/** A run counting since `sinceMin` minutes ago whose sandbox last reported `reportMin` minutes ago. */
async function countingRun(sinceMin: number, reportMin: number) {
  const { run } = await deadlineRun(deps, 'running');
  await deps.db.delete(usageDays).where(eq(usageDays.runId, run.id));
  await withTx(deps.db, (tx) => insertSandboxRow(tx, deps, { runId: run.id, generation: 1 }));
  await deps.db
    .update(sandboxes)
    .set({ status: 'running', lastSeenAt: ago(reportMin) })
    .where(eq(sandboxes.runId, run.id));
  await deps.db
    .update(runs)
    .set({ computeCountingSince: ago(sinceMin) })
    .where(eq(runs.id, run.id));
  return run.id;
}

describe('skipDowntime', () => {
  it('counts up to the last report before the downtime, then again from now; a second boot changes nothing', async () => {
    const id = await countingRun(190, 180);
    for (let boot = 1; boot <= 2; boot++) {
      await skipDowntime(deps);
      expect(await runRow(id)).toMatchObject({
        computeUsedMs: 10 * MIN,
        computeCountingSince: TEST_START_TIME,
      });
    }
    const days = await deps.db.select().from(usageDays).where(eq(usageDays.runId, id));
    expect(days.reduce((sum, d) => sum + d.ms, 0)).toBe(10 * MIN);
  });

  it('charges nothing for a run that began counting after the last report', async () => {
    const id = await countingRun(170, 180);
    await skipDowntime(deps);
    expect(await runRow(id)).toMatchObject({
      computeUsedMs: 0,
      computeCountingSince: TEST_START_TIME,
    });
  });

  it('leaves a run whose sandbox reported lately alone (another process was up)', async () => {
    const id = await countingRun(190, 1);
    await skipDowntime(deps);
    expect(await runRow(id)).toMatchObject({
      computeUsedMs: 0,
      computeCountingSince: ago(190),
    });
  });
});

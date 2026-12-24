import { sandboxes, usageDays } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import { createTestDeps, type TestDeps } from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { costReport, costReportForRun } from './cost-report.js';

let deps: TestDeps;
beforeAll(async () => {
  deps = await createTestDeps();
});
afterAll(async () => {
  await deps?.close();
});

const H = 3_600_000;
// Far from other specs' data: the db is shared, so the report only reads these days.
const NOW = new Date('2031-03-10T06:00:00Z');
const RATE = 0.1;

async function sandboxAt(runId: string, from: string, to: string | null) {
  const sb = await seedSandbox(deps, runId);
  await deps.db
    .update(sandboxes)
    .set({ createdAt: new Date(from), destroyedAt: to ? new Date(to) : null })
    .where(eq(sandboxes.id, sb.sandbox.id));
}

describe('costReport', () => {
  it('splits a sandbox across midnight, prices it and formats the table', async () => {
    const { run, user } = await seedRun(deps);
    await sandboxAt(run.id, '2031-03-08T22:00:00Z', '2031-03-09T03:00:00Z');
    await deps.db.insert(usageDays).values([
      { userId: user.id, runId: run.id, day: '2031-03-09', ms: 2 * H },
      // refunded time is still our cost
      { userId: user.id, runId: run.id, day: '2031-03-08', ms: H, refundedAt: NOW, refundReason: 'x' },
    ]);
    const report = await costReport(deps.db, { days: 3, now: NOW, sandboxHourUsd: RATE });
    const [d08, d09, d10] = report.rows;
    expect(d08).toMatchObject({ day: '2031-03-08', runs: 1, countedH: 1, sandboxH: 2 });
    expect(d09).toMatchObject({ day: '2031-03-09', runs: 1, countedH: 2, sandboxH: 3, ratio: 1.5 });
    expect(d09!.costUsd).toBeCloseTo(0.3);
    expect(d10).toMatchObject({ runs: 0, countedH: 0, ratio: null });
    expect(report.total).toMatchObject({ runs: 1, countedH: 3, sandboxH: 5 });

    const lines = report.text.split('\n');
    expect(lines[0]).toBe('day         runs  counted_h  sandbox_h  ratio  cost_usd');
    expect(lines[2]).toBe('2031-03-09     1       2.00       3.00   1.50      0.30');
    expect(lines[3]).toBe('2031-03-10     0       0.00       0.00      -      0.00');
    expect(lines[4]).toBe('total          1       3.00       5.00   1.67      0.50');
  });

  it('counts a live sandbox until now and shows ratio - without counted time', async () => {
    const { run } = await seedRun(deps);
    await sandboxAt(run.id, '2031-03-10T04:00:00Z', null);
    const report = await costReport(deps.db, { days: 1, now: NOW, sandboxHourUsd: RATE });
    expect(report.rows[0]).toMatchObject({ sandboxH: 2, ratio: null });
    expect(report.text.split('\n')[1]).toMatch(/ {3}-\s+0\.20$/);
  });
});

describe('costReportForRun', () => {
  it('lists the sandboxes and the totals', async () => {
    const { run, user } = await seedRun(deps);
    await sandboxAt(run.id, '2031-03-10T01:00:00Z', '2031-03-10T03:30:00Z');
    await deps.db.insert(usageDays).values({ userId: user.id, runId: run.id, day: '2031-03-10', ms: H });
    const res = await costReportForRun(deps.db, toApiId('run', run.id), { now: NOW, sandboxHourUsd: RATE });
    const lines = res.text.split('\n');
    expect(lines[1]).toContain('main');
    expect(lines[1]).toContain('2031-03-10T03:30:00.000Z');
    expect(lines[1]).toMatch(/2\.50$/);
    expect(lines[2]).toBe(`${toApiId('run', run.id)}: counted 1.00 h, sandbox 2.50 h, cost 0.25 USD`);
  });
});

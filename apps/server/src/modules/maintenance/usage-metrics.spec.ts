import { runs, users } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import {
  readUsageMetrics,
  reportUsageMetricsJob,
  USAGE_METRIC_FIELDS,
  USAGE_METRIC_EVENT,
} from './usage-metrics.js';

let deps: TestDeps;
const HOUR = 3600 * 1000;
const hoursAgo = (h: number) => new Date(TEST_START_TIME.getTime() - h * HOUR);

beforeAll(async () => {
  deps = await createTestDeps();
  deps.clock.set(TEST_START_TIME);

  // A user who signed up 2 hours ago and has a running run with a running sandbox.
  const fresh = await seedRun(deps, { status: 'running' });
  await deps.db
    .update(users)
    .set({ createdAt: hoursAgo(2), emailVerifiedAt: hoursAgo(2) })
    .where(eq(users.id, fresh.user.id));
  await deps.db
    .update(runs)
    .set({ createdAt: hoursAgo(1) })
    .where(eq(runs.id, fresh.run.id));
  await seedSandbox(deps, fresh.run.id, { status: 'running' });

  // An older user whose last run, 3 days ago, is done; its sandbox is destroyed.
  const weekly = await seedRun(deps, { status: 'done' });
  await deps.db
    .update(users)
    .set({ createdAt: hoursAgo(24 * 40) })
    .where(eq(users.id, weekly.user.id));
  await deps.db
    .update(runs)
    .set({ createdAt: hoursAgo(24 * 3) })
    .where(eq(runs.id, weekly.run.id));
  await seedSandbox(deps, weekly.run.id, { status: 'destroyed' });

  // A user whose only run was 20 days ago, and one with no run at all.
  const monthly = await seedRun(deps, { status: 'failed' });
  await deps.db
    .update(users)
    .set({ createdAt: hoursAgo(24 * 40) })
    .where(eq(users.id, monthly.user.id));
  await deps.db
    .update(runs)
    .set({ createdAt: hoursAgo(24 * 20) })
    .where(eq(runs.id, monthly.run.id));
  await deps.db.insert(users).values({
    email: 'no-runs@test.dev',
    passwordHash: 'x',
    createdAt: hoursAgo(24 * 40),
  });
});

afterAll(async () => {
  await deps?.close();
});

describe('readUsageMetrics', () => {
  it('counts users, active users per window, runs and running sandboxes on deps.clock', async () => {
    expect(await readUsageMetrics(deps)).toEqual({
      totalUsers: 4,
      verifiedUsers: 1,
      newUsers24h: 1,
      activeUsers24h: 1,
      activeUsers7d: 2,
      activeUsers30d: 3,
      runsStarted24h: 1,
      activeRuns: 1,
      runningSandboxes: 1,
    });
  });

  it('returns exactly the fields of USAGE_METRIC_FIELDS', async () => {
    expect(Object.keys(await readUsageMetrics(deps)).sort()).toEqual(
      [...USAGE_METRIC_FIELDS].sort(),
    );
  });
});

describe('report_usage_metrics', () => {
  it('logs the counts as one JSON line with metric "gx_usage", which the CloudWatch metric filters match', async () => {
    const info = vi.spyOn(deps.logger, 'info');
    try {
      await reportUsageMetricsJob({}, deps, { attempts: 1, maxAttempts: 1 });
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({
          metric: USAGE_METRIC_EVENT,
          totalUsers: 4,
          activeUsers7d: 2,
        }),
        'usage metrics',
      );
    } finally {
      info.mockRestore();
    }
  });
});

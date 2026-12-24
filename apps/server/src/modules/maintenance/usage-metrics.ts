import {
  ACTIVE_RUN_STATUSES,
  runs,
  sandboxes,
  users,
} from '@graph-execution-cloud/db';
import { count, countDistinct, gte, inArray, isNotNull } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { JobHandler } from '../../worker/jobs.js';

/**
 * `report_usage_metrics` (every 5 minutes): counts users, runs and sandboxes in the database and
 * logs them as one JSON line, for whatever reads the server's logs.
 */

/** The `metric` field of the log line: log queries match on it. */
export const USAGE_METRIC_EVENT = 'gx_usage';

export interface UsageMetrics {
  /** Every account, suspended ones included. */
  totalUsers: number;
  /** Accounts with a verified email. */
  verifiedUsers: number;
  /** Accounts created in the last 24 hours. */
  newUsers24h: number;
  /** Distinct users who started a run in the last 24 hours, 7 days and 30 days. */
  activeUsers24h: number;
  activeUsers7d: number;
  activeUsers30d: number;
  /** Runs started in the last 24 hours. */
  runsStarted24h: number;
  /** Runs in an active status now (queued to opening PRs). */
  activeRuns: number;
  /** Sandboxes creating or running now (paused ones use no compute). */
  runningSandboxes: number;
}

/** Every field of `UsageMetrics`. */
export const USAGE_METRIC_FIELDS = [
  'totalUsers',
  'verifiedUsers',
  'newUsers24h',
  'activeUsers24h',
  'activeUsers7d',
  'activeUsers30d',
  'runsStarted24h',
  'activeRuns',
  'runningSandboxes',
] as const satisfies readonly (keyof UsageMetrics)[];

const HOUR = 3600 * 1000;

export async function readUsageMetrics(deps: Deps): Promise<UsageMetrics> {
  const now = deps.clock.now().getTime();
  const since = (hours: number) => new Date(now - hours * HOUR);
  const { db } = deps;

  const activeUsers = async (hours: number) =>
    (
      await db
        .select({ n: countDistinct(runs.userId) })
        .from(runs)
        .where(gte(runs.createdAt, since(hours)))
    )[0]!.n;

  const [userCounts] = await db.select({ total: count() }).from(users);
  const [verified] = await db
    .select({ n: count() })
    .from(users)
    .where(isNotNull(users.emailVerifiedAt));
  const [newUsers] = await db
    .select({ n: count() })
    .from(users)
    .where(gte(users.createdAt, since(24)));
  const [started] = await db
    .select({ n: count() })
    .from(runs)
    .where(gte(runs.createdAt, since(24)));
  const [active] = await db
    .select({ n: count() })
    .from(runs)
    .where(inArray(runs.status, [...ACTIVE_RUN_STATUSES]));
  const [running] = await db
    .select({ n: count() })
    .from(sandboxes)
    .where(inArray(sandboxes.status, ['creating', 'running']));

  return {
    totalUsers: userCounts!.total,
    verifiedUsers: verified!.n,
    newUsers24h: newUsers!.n,
    activeUsers24h: await activeUsers(24),
    activeUsers7d: await activeUsers(24 * 7),
    activeUsers30d: await activeUsers(24 * 30),
    runsStarted24h: started!.n,
    activeRuns: active!.n,
    runningSandboxes: running!.n,
  };
}

export const reportUsageMetricsJob: JobHandler<unknown> = async (
  _payload,
  deps,
) => {
  const metrics = await readUsageMetrics(deps);
  deps.logger.info({ metric: USAGE_METRIC_EVENT, ...metrics }, 'usage metrics');
};

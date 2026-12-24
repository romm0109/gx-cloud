import type { AccountSummary } from '@graph-execution-cloud/contracts';
import { LIVE_RUN_STATUSES, runs, type Db } from '@graph-execution-cloud/db';
import { and, count, eq, inArray } from 'drizzle-orm';

/** What deleting the account removes, counted from stored rows: shown before the user confirms. */
export async function getAccountSummary(
  db: Db,
  userId: string,
): Promise<AccountSummary> {
  const [[all], [live]] = await Promise.all([
    db.select({ n: count() }).from(runs).where(eq(runs.userId, userId)),
    db
      .select({ n: count() })
      .from(runs)
      .where(
        and(
          eq(runs.userId, userId),
          inArray(runs.status, [...LIVE_RUN_STATUSES]),
        ),
      ),
  ]);
  return {
    runCount: Number(all?.n ?? 0),
    liveRunCount: Number(live?.n ?? 0),
  };
}

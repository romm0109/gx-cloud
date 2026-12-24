import { runEvents, type Tx } from '@graph-execution-cloud/db';
import { and, desc, eq, sql } from 'drizzle-orm';

/** Why a cancelled run ends: the reason its cancel was requested with. */
export type CancelReason = 'user_cancelled' | 'ai_unavailable' | 'out_of_hours';

/**
 * The reason the run's cancel was requested with, for the end once its work is published: the
 * `endReason` of its latest event with `cancelRequested: true` (`ai_unavailable`, `out_of_hours`), else
 * `user_cancelled`.
 */
export async function cancelEndReason(
  tx: Tx,
  runId: string,
): Promise<CancelReason> {
  const [row] = await tx
    .select({ data: runEvents.data })
    .from(runEvents)
    .where(
      and(
        eq(runEvents.runId, runId),
        sql`${runEvents.data}->>'cancelRequested' = 'true'`,
      ),
    )
    .orderBy(desc(runEvents.id))
    .limit(1);
  const endReason = (row?.data as { endReason?: string } | undefined)
    ?.endReason;
  return endReason === 'ai_unavailable' || endReason === 'out_of_hours'
    ? endReason
    : 'user_cancelled';
}

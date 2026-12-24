import type { EndReason, RunStatus } from '@graph-execution-cloud/contracts';
import {
  runs,
  usageDays,
  type EndKind,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, eq, isNull } from 'drizzle-orm';

/** Refunds (PRD 7.16): the one place that decides which ends give the run's working hours back. */

/**
 * R1, the one charging rule. Refunded: `failed` (`setup_failed` too, though its kind is `user`); `cancelled` with no merged task;
 * `sign_in_timeout`; `approval_expired`; `github_revoked`; `repo_access_lost`; any end of ours (even `partial`).
 * Charged: `out_of_hours` (always), `done`, `partial` for work or the compute limit, `cancelled` with merged work.
 */
export function isRefunded(end: {
  status: RunStatus;
  endReason: EndReason | string | null;
  endKind: EndKind | null;
  mergedTasks: number;
}): boolean {
  if (end.endKind === 'ours') return true;
  // Out of hours: the hours were used up; not even a run with no merged task is given back.
  if (end.endReason === 'out_of_hours') return false;
  if (end.status === 'failed') return true;
  if (
    (end.status === 'cancelled' || end.status === 'partial') &&
    end.mergedTasks === 0
  )
    return true;
  return (
    end.endReason === 'sign_in_timeout' ||
    end.endReason === 'approval_expired' ||
    end.endReason === 'github_revoked' ||
    end.endReason === 'repo_access_lost'
  );
}

/**
 * Gives the run's working hours back: marks every row of the run in `usage_days` refunded
 * and sets `runs.hours_refunded_at`, so stretches recorded later are refunded too. At most
 * once per run: false when it was already refunded; true otherwise, even with no rows.
 */
export async function refundHours(
  tx: Tx,
  run: { id: string },
  /** The run's end reason, or `ours`. */
  reason: string,
  now: Date,
): Promise<boolean> {
  const marked = await tx
    .update(runs)
    .set({ hoursRefundedAt: now })
    .where(and(eq(runs.id, run.id), isNull(runs.hoursRefundedAt)))
    .returning({ id: runs.id });
  if (marked.length === 0) return false;
  await tx
    .update(usageDays)
    .set({ refundReason: reason, refundedAt: now, updatedAt: now })
    .where(and(eq(usageDays.runId, run.id), isNull(usageDays.refundedAt)));
  return true;
}

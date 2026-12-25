import {
  ACTIVE_RUN_STATUSES,
  type ActiveRunUsage,
} from '@graph-execution-cloud/contracts';
import {
  runs,
  usageDays,
  type Db,
  type Tx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  sql,
} from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { computeUsedMs } from '../runs/compute.js';
import { getRunSummary } from '../runs/service.js';
import { startOfUtcDay, utcDay } from './limits.js';

/**
 * Working hours (`usage_days`): how long each run worked on each UTC day. Every end of a
 * working stretch (`closeStretch`) records it here.
 */

const DAY_MS = 86_400_000;

/**
 * Records the working stretch `[since, until)` of the run, split at each 00:00 UTC: each day's
 * part is added to the run's row of that day. A no-op when `until <= since`. A run already
 * refunded (`runs.hours_refunded_at`) gets its new rows refunded too.
 */
export async function recordStretch(
  tx: Tx,
  run: { userId: string; runId: string },
  since: Date,
  until: Date,
): Promise<void> {
  if (until.getTime() <= since.getTime()) return;
  const [row] = await tx
    .select({
      hoursRefundedAt: runs.hoursRefundedAt,
      endReason: runs.endReason,
      endKind: runs.endKind,
    })
    .from(runs)
    .where(eq(runs.id, run.runId));
  let refund: { refundReason: string; refundedAt: Date } | null = null;
  if (row?.hoursRefundedAt) {
    const [refunded] = await tx
      .select({ reason: usageDays.refundReason })
      .from(usageDays)
      .where(
        and(eq(usageDays.runId, run.runId), isNotNull(usageDays.refundedAt)),
      )
      .limit(1);
    refund = {
      refundReason:
        refunded?.reason ?? row.endReason ?? row.endKind ?? 'refunded',
      refundedAt: row.hoursRefundedAt,
    };
  }

  let from = since.getTime();
  const end = until.getTime();
  while (from < end) {
    const dayStart = startOfUtcDay(new Date(from)).getTime();
    const to = Math.min(end, dayStart + DAY_MS);
    await tx
      .insert(usageDays)
      .values({
        userId: run.userId,
        runId: run.runId,
        day: utcDay(new Date(from)),
        ms: to - from,
        ...(refund ?? {}),
        createdAt: until,
        updatedAt: until,
      })
      .onConflictDoUpdate({
        target: [usageDays.runId, usageDays.day],
        set: {
          ms: sql`${usageDays.ms} + excluded.ms`,
          updatedAt: until,
        },
      });
    from = to;
  }
}

/** The user's active runs, newest first. */
function activeRunsOf(tx: Tx | Db, userId: string) {
  return tx
    .select({
      id: runs.id,
      title: runs.title,
      computeUsedMs: runs.computeUsedMs,
      computeCountingSince: runs.computeCountingSince,
    })
    .from(runs)
    .where(
      and(
        eq(runs.userId, userId),
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
    .orderBy(desc(runs.createdAt), desc(runs.id));
}

/** The user's active runs, newest first, each with its working time so far. */
export async function activeRunUsage(
  deps: Pick<Deps, 'db' | 'config' | 'clock'>,
  userId: string,
): Promise<ActiveRunUsage[]> {
  const db: Db = deps.db;
  const now = deps.clock.now();
  const active = await activeRunsOf(db, userId);
  const summaries = await Promise.all(
    active.map((r) => getRunSummary(deps, r.id)),
  );
  return active.flatMap((run, i) => {
    const summary = summaries[i];
    if (!summary) return [];
    return [
      {
        id: toApiId('run', run.id),
        title: run.title,
        status: summary.status,
        needsInput: summary.needsInput,
        paused: summary.paused,
        usedMs: computeUsedMs(run, now),
      },
    ];
  });
}

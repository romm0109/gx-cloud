import {
  ACTIVE_RUN_STATUSES,
  type HoursBalanceView,
} from '@graph-execution-cloud/contracts';
import {
  runs,
  usageDays,
  users,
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
  isNull,
  sql,
} from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { balanceOf } from './balance.js';
import { getRunSummary } from '../runs/service.js';
import { startOfUtcDay, utcDay } from './limits.js';

/**
 * Working hours (`usage_days`): how long each run worked on each UTC day. Every end of a
 * working stretch (`closeStretch`) records it here; `balanceOf` adds the stretches still
 * counting. A refunded run's rows carry the refund and don't count.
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

/** The user's active runs, newest first, with what the balance needs. */
function activeRunsOf(tx: Tx | Db, userId: string) {
  return tx
    .select({
      id: runs.id,
      title: runs.title,
      computeCountingSince: runs.computeCountingSince,
      hoursRefundedAt: runs.hoursRefundedAt,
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

/**
 * Each run's non-refunded ms since `since` (rows created at or after it, as `balanceOf` counts),
 * plus the live stretch of a counting run from `max(counting since, since)`.
 */
async function msByRun(
  tx: Tx | Db,
  userId: string,
  since: Date | null,
): Promise<Map<string, number>> {
  if (!since) return new Map();
  const rows = await tx
    .select({ runId: usageDays.runId, ms: sql<string>`sum(${usageDays.ms})` })
    .from(usageDays)
    .where(
      and(
        eq(usageDays.userId, userId),
        isNull(usageDays.refundedAt),
        sql`${usageDays.createdAt} >= ${since}`,
      ),
    )
    .groupBy(usageDays.runId);
  return new Map(
    rows.flatMap((r) => (r.runId ? [[r.runId, Number(r.ms)] as const] : [])),
  );
}

/** `GET /api/v1/usage/balance`: the hour balance and the user's active runs, newest first. */
export async function hoursBalanceView(
  deps: Pick<Deps, 'db' | 'config' | 'clock'>,
  userId: string,
): Promise<HoursBalanceView> {
  const db: Db = deps.db;
  const now = deps.clock.now();
  const [balance, active, [user]] = await Promise.all([
    balanceOf(db, userId, now),
    activeRunsOf(db, userId),
    db
      .select({ since: users.balanceSince })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
  ]);
  const since = user?.since ?? null;
  const recorded = await msByRun(db, userId, since);
  const summaries = await Promise.all(
    active.map((r) => getRunSummary(deps, r.id)),
  );
  return {
    grantedMs: balance.grantedMs,
    usedMs: balance.usedMs,
    leftMs: Math.max(0, balance.leftMs),
    trial: balance.trial,
    onTrial: balance.onlyTrial,
    activeRuns: active.flatMap((run, i) => {
      const summary = summaries[i];
      if (!summary) return [];
      const live =
        since && run.computeCountingSince && !run.hoursRefundedAt
          ? Math.max(
              0,
              now.getTime() -
                Math.max(run.computeCountingSince.getTime(), since.getTime()),
            )
          : 0;
      return [
        {
          id: toApiId('run', run.id),
          title: run.title,
          status: summary.status,
          needsInput: summary.needsInput,
          paused: summary.paused,
          counting: run.computeCountingSince !== null,
          usedMs: (recorded.get(run.id) ?? 0) + live,
        },
      ];
    }),
  };
}

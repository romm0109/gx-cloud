import { ACTIVE_RUN_STATUSES } from '@graph-execution-cloud/contracts';
import {
  githubConnections,
  hourGrants,
  runs,
  trialClaims,
  usageDays,
  users,
  type Db,
  type HourGrantKind,
  type Tx,
} from '@graph-execution-cloud/db';
import { CONTACT_EMAIL, toApiId } from '@graph-execution-cloud/shared';
import { and, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { notify } from '../notifications/service.js';

/**
 * The hour balance: working hours granted (`hour_grants`) minus the hours used since
 * `users.balance_since`. Takes no lock: callers decide.
 */

export interface Balance {
  grantedMs: number;
  usedMs: number;
  /** `grantedMs - usedMs`, raw: it may go below 0 by one watchdog round. Callers compare `<= 0`. */
  leftMs: number;
  trial: 'none' | 'active' | 'used_elsewhere';
  /** The user's newest grant, for dedupe keys. */
  latestGrantId: string | null;
  /** Every grant is a trial grant (for the "(free trial)" copy). */
  onlyTrial: boolean;
}

/**
 * The user's balance at `now`.
 *
 * - `grantedMs`: the sum of `hour_grants.ms` (negative admin grants lower it).
 * - `usedMs`: the non-refunded `usage_days.ms` rows **created at or after** `balance_since`
 *   (a row's `created_at` is when its run first worked that day, so earlier usage never counts;
 *   a row created before `balance_since` that keeps accruing after it is not charged: a deliberate
 *   choice, it only matters for runs working across the grant),
 *   plus the live stretch of each counting, non-refunded active run, from
 *   `max(compute_counting_since, balance_since)` to `now`. With `balance_since` null, 0.
 * - `trial`: `active` with a trial grant; else `used_elsewhere` when the user's GitHub account's
 *   trial was claimed by another user or by a since-deleted one; else `none`.
 */
export async function balanceOf(
  tx: Tx | Db,
  userId: string,
  now: Date,
): Promise<Balance> {
  const [user] = await tx
    .select({ balanceSince: users.balanceSince })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  const since = user?.balanceSince ?? null;

  const grants = await tx
    .select({ id: hourGrants.id, kind: hourGrants.kind, ms: hourGrants.ms })
    .from(hourGrants)
    .where(eq(hourGrants.userId, userId))
    .orderBy(desc(hourGrants.createdAt), desc(hourGrants.id));
  const grantedMs = grants.reduce((sum, g) => sum + Number(g.ms), 0);

  let usedMs = 0;
  if (since) {
    const [recorded] = await tx
      .select({ ms: sql<string>`coalesce(sum(${usageDays.ms}), 0)` })
      .from(usageDays)
      .where(
        and(
          eq(usageDays.userId, userId),
          isNull(usageDays.refundedAt),
          sql`${usageDays.createdAt} >= ${since}`,
        ),
      );
    usedMs += Number(recorded?.ms ?? 0);
    const counting = await tx
      .select({ since: runs.computeCountingSince })
      .from(runs)
      .where(
        and(
          eq(runs.userId, userId),
          inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
          isNotNull(runs.computeCountingSince),
          isNull(runs.hoursRefundedAt),
        ),
      );
    for (const run of counting) {
      if (!run.since) continue;
      const from = Math.max(run.since.getTime(), since.getTime());
      usedMs += Math.max(0, now.getTime() - from);
    }
  }

  let trial: Balance['trial'] = 'none';
  if (grants.some((g) => g.kind === 'trial')) trial = 'active';
  else {
    const [claim] = await tx
      .select({ userId: trialClaims.userId })
      .from(githubConnections)
      .innerJoin(
        trialClaims,
        eq(trialClaims.githubUserId, githubConnections.githubUserId),
      )
      .where(eq(githubConnections.userId, userId))
      .limit(1);
    if (claim && claim.userId !== userId) trial = 'used_elsewhere';
  }

  return {
    grantedMs,
    usedMs,
    leftMs: grantedMs - usedMs,
    trial,
    latestGrantId: grants[0]?.id ?? null,
    onlyTrial: grants.length > 0 && grants.every((g) => g.kind === 'trial'),
  };
}

/** Inserts a grant and starts the user's balance (`balance_since`) when it hasn't started. */
export async function addGrant(
  tx: Tx,
  userId: string,
  grant: { kind: HourGrantKind; ms: number; reason?: string | null },
  now: Date,
): Promise<string> {
  const [row] = await tx
    .insert(hourGrants)
    .values({
      userId,
      kind: grant.kind,
      ms: grant.ms,
      reason: grant.reason ?? null,
      createdAt: now,
    })
    .returning({ id: hourGrants.id });
  await tx
    .update(users)
    .set({ balanceSince: now })
    .where(and(eq(users.id, userId), isNull(users.balanceSince)));
  return row!.id;
}

/**
 * The free trial, once per GitHub account: records the claim and, only when it was new, grants
 * `TRIAL_HOURS`. A claim that exists (of another user, or of a deleted one) grants nothing.
 */
export async function claimTrial(
  tx: Tx,
  deps: Pick<Deps, 'config'>,
  userId: string,
  githubUserId: number,
  now: Date,
): Promise<'granted' | 'already_claimed'> {
  const [claim] = await tx
    .insert(trialClaims)
    .values({ githubUserId, userId, claimedAt: now })
    .onConflictDoNothing()
    .returning({ githubUserId: trialClaims.githubUserId });
  if (!claim) return 'already_claimed';
  await addGrant(
    tx,
    userId,
    { kind: 'trial', ms: Math.round(deps.config.TRIAL_HOURS * 3_600_000) },
    now,
  );
  return 'granted';
}

/** The `no_balance` notification, once per user and latest grant. */
export async function notifyNoBalance(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'config'>,
  userId: string,
  run?: { id: string; title: string },
): Promise<void> {
  const [latest] = await tx
    .select({ id: hourGrants.id })
    .from(hourGrants)
    .where(eq(hourGrants.userId, userId))
    .orderBy(desc(hourGrants.createdAt), desc(hourGrants.id))
    .limit(1);
  const latestGrantId = latest?.id ?? null;
  await notify(tx, deps, {
    userId,
    kind: 'no_balance',
    dedupeKey: `no_balance:${userId}:${latestGrantId ?? 'none'}`,
    text: run
      ? `${run.title} saved its work and stopped. Email ${CONTACT_EMAIL} for more hours, then resume it within 30 days.`
      : `You have no working hours left. Need more hours? Email ${CONTACT_EMAIL}.`,
    href: run ? `/runs/${toApiId('run', run.id)}` : '/usage',
    ...(run ? { runId: run.id } : {}),
  });
}

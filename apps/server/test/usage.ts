import { hourGrants, runs, usageDays, users } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { Deps } from '../src/deps.js';

/** Test data for the day's working hours (`usage_days`), written straight into the database. */

/** Records `ms` of working time for the run on `day` (today's UTC day by default). */
export async function seedHours(
  deps: Pick<Deps, 'db' | 'clock'>,
  run: { userId: string; id: string },
  ms: number,
  day = deps.clock.now().toISOString().slice(0, 10),
): Promise<void> {
  await deps.db
    .insert(usageDays)
    .values({ userId: run.userId, runId: run.id, day, ms });
}

/** Whether the run's hours were refunded, and its `usage_days` rows. */
export async function hoursRefundOf(
  deps: Pick<Deps, 'db'>,
  runId: string,
): Promise<{
  refundedAt: Date | null;
  rows: (typeof usageDays.$inferSelect)[];
}> {
  const [run] = await deps.db
    .select({ at: runs.hoursRefundedAt })
    .from(runs)
    .where(eq(runs.id, runId));
  const rows = await deps.db
    .select()
    .from(usageDays)
    .where(eq(usageDays.runId, runId));
  return { refundedAt: run?.at ?? null, rows };
}

/** Whether the run's hours were refunded (`runs.hours_refunded_at` is set). */
export async function isHoursRefunded(
  deps: Pick<Deps, 'db'>,
  runId: string,
): Promise<boolean> {
  return (await hoursRefundOf(deps, runId)).refundedAt !== null;
}

/** The run's first refunded `usage_days` row, or undefined when none is refunded. */
export async function refundOf(
  deps: Pick<Deps, 'db'>,
  runId: string,
): Promise<(typeof usageDays.$inferSelect) | undefined> {
  const { rows } = await hoursRefundOf(deps, runId);
  return rows.find((r) => r.refundedAt !== null);
}

/**
 * Sets the user's granted hours to `ms` (replacing any grants), with the balance counting from the epoch so every
 * `usage_days` row seeded counts as used.
 */
export async function seedGrant(
  deps: Pick<Deps, 'db'>,
  userId: string,
  ms: number,
): Promise<void> {
  await deps.db.delete(hourGrants).where(eq(hourGrants.userId, userId));
  await deps.db.insert(hourGrants).values({ userId, kind: 'admin', ms });
  await deps.db
    .update(users)
    .set({ balanceSince: new Date(0) })
    .where(eq(users.id, userId));
}

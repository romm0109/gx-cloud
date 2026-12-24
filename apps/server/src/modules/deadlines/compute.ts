import {
  ACTIVE_RUN_STATUSES,
  runs,
  slices,
  users,
  withTx,
  type Db,
} from '@graph-execution-cloud/db';
import { and, asc, eq, exists, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { CONTACT_EMAIL } from '@graph-execution-cloud/shared';
import { notify } from '../notifications/service.js';
import { stopRunForHours } from '../runs/cancel.js';
import { anySliceBuilding } from '../sandboxes/slice-jobs.js';
import { balanceOf, notifyNoBalance } from '../usage/balance.js';
import { LOW_BALANCE_MS } from '../usage/limits.js';
import type { DeadlineChecker } from './types.js';

/**
 * The hour balance (`balanceOf`) of a user with a working run. Under `LOW_BALANCE_MS` (and above
 * 0) one `low_balance` notification per latest grant. At 0 every working run of the user stops
 * (`stopRunForHours`: it saves its work and ends `cancelled` / `out_of_hours`) and the user gets
 * one `no_balance` notification naming it. `internal` users are skipped. Each happens once: the
 * dedupe keys and the runs' own state are the record. A working run is one that counts, or one
 * that builds without counting because nothing was left when it began (`startCounting`): `due`
 * selects the users with one. Lock order: the user, then their runs in id order.
 */

/** `1 h 36 min`, `2 h`, `45 min`. */
export function formatCompute(ms: number): string {
  const total = Math.floor(ms / 60_000);
  const h = Math.floor(total / 60);
  const m = total % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

/**
 * The active runs that count, or that may be building without counting: `running`, with a slice in
 * its build/test step and not waiting for the AI provider.
 */
const maybeWorking = (db: Pick<Db, 'select'>) =>
  and(
    inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
    or(
      isNotNull(runs.computeCountingSince),
      and(
        eq(runs.status, 'running'),
        isNull(runs.waitingForAiSince),
        exists(
          db
            .select({ id: slices.id })
            .from(slices)
            .where(
              and(
                eq(slices.runId, runs.id),
                inArray(slices.state, ['running', 'testing']),
              ),
            ),
        ),
      ),
    ),
  );

export const compute: DeadlineChecker = {
  name: 'compute',

  async due(db) {
    const rows = await db
      .selectDistinct({ userId: runs.userId })
      .from(runs)
      .where(maybeWorking(db));
    return rows.map((r) => r.userId);
  },

  async handle(deps, userId, now) {
    await withTx(deps.db, async (tx) => {
      const [user] = await tx
        .select({ id: users.id, plan: users.plan })
        .from(users)
        .where(eq(users.id, userId))
        .for('update');
      if (!user || user.plan === 'internal') return;
      const { leftMs, latestGrantId } = await balanceOf(tx, userId, now);

      if (leftMs > 0) {
        if (leftMs >= LOW_BALANCE_MS) return;
        const sent = await notify(tx, deps, {
          userId,
          kind: 'low_balance',
          dedupeKey: `low_balance:${userId}:${latestGrantId ?? 'none'}`,
          text: `You have ${formatCompute(leftMs)} of working time left. Need more hours? Email ${CONTACT_EMAIL}.`,
          href: '/usage',
        });
        if (sent) deps.logger.info({ userId, leftMs }, 'low balance warning sent');
        return;
      }

      const working = await tx
        .select()
        .from(runs)
        .where(and(eq(runs.userId, userId), maybeWorking(tx)))
        .orderBy(asc(runs.id))
        .for('update');
      for (const run of working) {
        // Not counting: it works only while a slice builds in a live sandbox.
        if (!run.computeCountingSince && !(await anySliceBuilding(tx, run.id))) continue;
        const stopped = await stopRunForHours(tx, deps, run);
        if (!stopped) continue;
        await notifyNoBalance(tx, deps, userId, { id: run.id, title: run.title });
        deps.logger.info(
          { userId, runId: run.id, leftMs },
          'out of hours: the run stops',
        );
      }
    });
  },
};

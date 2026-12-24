import { runs, withTx } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, isNotNull, lte } from 'drizzle-orm';
import { notify } from '../notifications/service.js';
import { GITHUB_HOLD_ENDED_DETAIL, githubNeededNotice } from '../prs/github-hold.js';
import { endDetailFor } from '../runs/end-details.js';
import { endRun } from '../runs/service.js';
import type { DeadlineChecker } from './types.js';

/**
 * The end of the GitHub hold (run-retry PRD §7.10): an `waiting_for_github` run past
 * `github_hold_until` ends `partial` / `github_revoked`, or `partial` / `repo_access_lost` when
 * we lost access to one of its repos (R4.5; refunded the same). Its slice repos stay
 * `waiting_for_github`, so reconnecting GitHub still opens its PRs until the purge.
 */
export const githubHold: DeadlineChecker = {
  name: 'github_hold',

  async due(db, now) {
    const rows = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(eq(runs.status, 'waiting_for_github'), lte(runs.githubHoldUntil, now)),
      );
    return rows.map((r) => r.id);
  },

  async handle(deps, id, now) {
    await withTx(deps.db, async (tx) => {
      const [run] = await tx
        .select()
        .from(runs)
        .where(eq(runs.id, id))
        .for('update');
      if (
        !run ||
        run.status !== 'waiting_for_github' ||
        !run.githubHoldUntil ||
        run.githubHoldUntil.getTime() > now.getTime()
      )
        return;
      const lost = run.githubHoldReason === 'repo_access_lost';
      const endDetail = lost
        ? (endDetailFor('repo_access_lost', {
            status: 'partial',
            merged: 0,
            notDone: [],
            dropped: [],
            repo: run.githubHoldRepo ?? undefined,
          }) ?? GITHUB_HOLD_ENDED_DETAIL)
        : GITHUB_HOLD_ENDED_DETAIL;
      const { changed } = await endRun(tx, deps, id, {
        status: 'partial',
        endReason: lost ? 'repo_access_lost' : 'github_revoked',
        endDetail,
      });
      if (!changed) return;
      await notify(tx, deps, {
        userId: run.userId,
        kind: 'run_partial',
        dedupeKey: `run_partial:${id}`,
        text: `${run.title}: ${endDetail}`,
        href: `/runs/${toApiId('run', id)}`,
        runId: id,
      });
      deps.logger.info({ runId: id }, 'the GitHub hold ended');
    });
  },
};

const DAY = 24 * 3600_000;

/** The days after `github_blocked_at` a run waiting for GitHub reminds the user. */
export const GITHUB_REMINDER_DAYS = [1, 3, 6] as const;

/**
 * The reminders of a run waiting for GitHub (run redesign R12): a `reminder` on days 1, 3 and 6
 * after `github_blocked_at` (dedupe `github_needed:<runId>:d<n>`), with the `github_needed` text.
 * Only the latest day reached is sent, so a late check never sends a burst.
 */
export const githubReminders: DeadlineChecker = {
  name: 'github_reminders',

  async due(db, now) {
    const rows = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.status, 'waiting_for_github'),
          isNotNull(runs.githubBlockedAt),
          lte(runs.githubBlockedAt, new Date(now.getTime() - GITHUB_REMINDER_DAYS[0] * DAY)),
        ),
      );
    return rows.map((r) => r.id);
  },

  async handle(deps, id, now) {
    await withTx(deps.db, async (tx) => {
      const [run] = await tx
        .select()
        .from(runs)
        .where(eq(runs.id, id))
        .for('update');
      if (!run || run.status !== 'waiting_for_github' || !run.githubBlockedAt) return;
      const elapsed = now.getTime() - run.githubBlockedAt.getTime();
      const day = [...GITHUB_REMINDER_DAYS].reverse().find((d) => elapsed >= d * DAY);
      if (day === undefined) return;
      const sent = await notify(tx, deps, {
        userId: run.userId,
        kind: 'reminder',
        dedupeKey: `github_needed:${id}:d${day}`,
        ...githubNeededNotice(run),
        runId: id,
      });
      if (sent) deps.logger.info({ runId: id, day }, 'reminded the user to reconnect GitHub');
    });
  },
};

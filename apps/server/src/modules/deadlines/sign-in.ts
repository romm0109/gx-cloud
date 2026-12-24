import { runEvents, runs, withTx, type Tx } from '@graph-execution-cloud/db';
import { and, desc, eq, gt, isNotNull, isNull, lte, sql } from 'drizzle-orm';
import { endRun } from '../runs/service.js';
import { recoverRun } from '../sandboxes/recovery.js';
import { relaySignInTimedOut } from '../sandboxes/relay-restart.js';
import type { DeadlineChecker } from './types.js';

/**
 * The sign-in deadlines of a subscription run (PRD 6.3, run-retry PRD §7.11):
 * - `signIn`: still signing in past `sign_in_expires_at` (30 minutes after the first accepted
 *   link) ends the run `cancelled` / `sign_in_timeout`, refunded. A run whose login relay came back
 *   only to record demos publishes without them instead (`relaySignInTimedOut`). A resumed run
 *   (R9) nobody signed in to since the resume is cancelled again (`user_cancelled`, not refunded),
 *   so it can still be resumed.
 * - `signInLink`: no link at all past `sign_in_link_due_at` (10 minutes after `hello`) ends it
 *   `failed` / `internal_error`, refunded, after the sandbox was replaced up to `MAX_RECOVERIES` times (an ours error).
 */

/** How long the user has to sign in, from the first accepted sign-in link. */
export const SIGN_IN_WINDOW_MS = 30 * 60_000;

/** How long after `hello` the sandbox has to show a sign-in link. */
export const SIGN_IN_LINK_DUE_MS = 10 * 60_000;

export const SIGN_IN_TIMEOUT_DETAIL =
  "Nobody signed in within 30 minutes. You weren't charged.";

export const RESUME_SIGN_IN_TIMEOUT_DETAIL =
  'Nobody signed in within 30 minutes of resuming, so the run is cancelled again. You can resume it again.';

export const SIGN_IN_LINK_MISSING_DETAIL =
  "The workspace didn't show a sign-in link in time.";

export const signIn: DeadlineChecker = {
  name: 'sign_in',

  async due(db, now) {
    const rows = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.status, 'signing_in'),
          isNotNull(runs.signInExpiresAt),
          lte(runs.signInExpiresAt, now),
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
      if (!run || run.status !== 'signing_in' || !run.signInExpiresAt) return;
      if (run.signInExpiresAt.getTime() > now.getTime()) return;
      deps.logger.info(
        { runId: id, signInExpiresAt: run.signInExpiresAt.toISOString() },
        'sign-in expired',
      );
      // The login relay came back only for demos: the slices publish without them.
      if (await relaySignInTimedOut(tx, deps, run)) return;
      // Resumed, but never signed in: back to how the user left it, still resumable.
      if (await signingInSinceResume(tx, id)) {
        await endRun(tx, deps, id, {
          status: 'cancelled',
          endReason: 'user_cancelled',
          endDetail: RESUME_SIGN_IN_TIMEOUT_DETAIL,
        });
        return;
      }
      await endRun(tx, deps, id, {
        status: 'cancelled',
        endReason: 'sign_in_timeout',
        endDetail: SIGN_IN_TIMEOUT_DETAIL,
      });
    });
  },
};

/**
 * Whether the run was resumed (`cancelled → starting`) and hasn't signed in since: no
 * `run.status` event after the resume left `signing_in`.
 */
async function signingInSinceResume(tx: Tx, runId: string): Promise<boolean> {
  const [resume] = await tx
    .select({ id: runEvents.id })
    .from(runEvents)
    .where(
      and(
        eq(runEvents.runId, runId),
        eq(runEvents.type, 'run.status'),
        sql`${runEvents.data}->>'from' = 'cancelled'`,
        sql`${runEvents.data}->>'to' = 'starting'`,
      ),
    )
    .orderBy(desc(runEvents.id))
    .limit(1);
  if (!resume) return false;
  const [signedIn] = await tx
    .select({ id: runEvents.id })
    .from(runEvents)
    .where(
      and(
        eq(runEvents.runId, runId),
        eq(runEvents.type, 'run.status'),
        gt(runEvents.id, resume.id),
        sql`${runEvents.data}->>'from' = 'signing_in'`,
      ),
    )
    .limit(1);
  return !signedIn;
}

export const signInLink: DeadlineChecker = {
  name: 'sign_in_link',

  async due(db, now) {
    const rows = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.status, 'signing_in'),
          isNull(runs.signInUrl),
          isNotNull(runs.signInLinkDueAt),
          lte(runs.signInLinkDueAt, now),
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
      if (!run || run.status !== 'signing_in' || run.signInUrl) return;
      if (!run.signInLinkDueAt) return;
      if (run.signInLinkDueAt.getTime() > now.getTime()) return;
      // An ours error (R3): the sandbox is replaced, and after the limit the run ends `internal_error`.
      const r = await recoverRun(
        tx,
        deps,
        id,
        'sandbox_unresponsive',
        undefined,
        SIGN_IN_LINK_MISSING_DETAIL,
      );
      if (!r.recovered && !r.failed)
        await endRun(tx, deps, id, {
          status: 'failed',
          endReason: 'internal_error',
          detailContext: { cause: SIGN_IN_LINK_MISSING_DETAIL },
          patch: { endKind: 'ours', endCause: SIGN_IN_LINK_MISSING_DETAIL },
        });
    });
  },
};

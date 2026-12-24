import { runs, slices, type RunStatus } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { closeNotifications } from '../../modules/notifications/service.js';
import { moveRun } from '../../modules/runs/state.js';
import { resumeSliceSandboxes } from '../../modules/sandboxes/pause-jobs.js';
import { resumeRecoveredRun } from '../../modules/sandboxes/recovery.js';
import { afterRelaySignedIn } from '../../modules/sandboxes/relay-restart.js';
import { scheduleSlices } from '../../modules/sandboxes/slice-jobs.js';
import { settleSlicedRun } from '../../modules/sandboxes/slice-recovery.js';
import type { EventHandler } from './index.js';

/**
 * Claude Code accepted the sign-in (subscription mode, PRD 6.3, 7.3). A new run goes on to
 * `setting_up`, where compute starts counting; a run signing in again after a recovery goes
 * back to where it was (PRD 7.13).
 */
export const signedIn: EventHandler<'signed_in'> = async (ctx) => {
  const { tx, deps } = ctx;
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, ctx.run.id))
    .for('update');
  if (!run || run.status !== 'signing_in') {
    deps.logger.info(
      { runId: ctx.run.id, status: run?.status ?? ctx.run.status },
      'signed_in ignored: the run isn’t signing in',
    );
    return;
  }
  const now = deps.clock.now();
  deps.logger.info(
    {
      runId: run.id,
      sandboxId: ctx.sandbox.id,
      generation: ctx.sandbox.generation,
      signInExpiresAt: run.signInExpiresAt?.toISOString() ?? null,
    },
    'sign-in finished',
  );
  const cleared = {
    signInUrl: null,
    signInUserCode: null,
    signInExpiresAt: null,
    signInLinkDueAt: null,
  };
  // `moveRun` starts compute when the run enters `running` (a resume there included).
  let to: RunStatus;
  if (run.relayRestartTo) {
    // The main sandbox came back only for the login relay (R6): the held slices and demos go on.
    to = await afterRelaySignedIn(tx, deps, run, cleared);
  } else if (run.recoveryCount > 0) {
    to = await resumeRecoveredRun(tx, deps, run, now, cleared);
    // Signed in again after the main sandbox was lost (R6): the paused slices go on, and whatever
    // changed while the run recovered (a slice that finished) is caught up.
    await resumeSliceSandboxes(tx, deps, run.id);
    // A Codex subscription run's new main sandbox gets its next step (`nextMainSandboxStep`).
    if (to === 'running') {
      const [anySlice] = await tx
        .select({ id: slices.id })
        .from(slices)
        .where(eq(slices.runId, run.id))
        .limit(1);
      if (anySlice) {
        await scheduleSlices(tx, deps, run.id);
        await settleSlicedRun(tx, deps, run.id);
      }
    }
  } else {
    to = 'setting_up';
    await moveRun(tx, run.id, to, cleared, { logger: deps.logger, now });
  }
  // Signed in: the run's "Needs you" sign-in item closes.
  await closeNotifications(tx, {
    userId: run.userId,
    kinds: ['sign_in_needed'],
    runId: run.id,
    now,
  });
  ctx.run = { ...ctx.run, ...cleared, status: to };
};

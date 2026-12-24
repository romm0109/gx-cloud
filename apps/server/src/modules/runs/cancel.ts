import type { RunDetail } from '@graph-execution-cloud/contracts';
import {
  ACTIVE_RUN_STATUSES,
  questions,
  runs,
  sandboxes,
  slices,
  tasks,
  withTx,
  type Tx,
} from '@graph-execution-cloud/db';
import { fromApiId } from '@graph-execution-cloud/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { appendRunEvent } from '../events/service.js';
import { settlePublishedRun } from '../prs/slice-publish.js';
import { cancelPendingRequests } from '../sandboxes/admission.js';
import { stopDemosForCancel } from '../sandboxes/demo-jobs.js';
import { liveSliceSandboxes, skipSlice } from '../sandboxes/slice-jobs.js';
import { buildsInSliceSandboxes } from '../sandboxes/slice-mode.js';
import type { CancelReason } from './cancel-reason.js';
import { sendCommand, shutDownSandboxes } from './commands.js';
import { stopCounting } from './compute.js';
import { endRun, getRunDetail, runNotFound } from './service.js';
import { moveRun } from './state.js';

/**
 * Cancelling a run (R2, R9), the same from the dashboard and from MCP `cancel_run`. It sets
 * `runs.cancel_requested_at`, and the run always ends `cancelled` (`user_cancelled`) with no
 * notification. A run whose AI provider stayed unavailable (`ai_unavailable`, R4.4) stops the
 * same way and ends `cancelled` / `ai_unavailable` (`stopRunForAi`; the reason is carried on
 * the cancel's event, `cancelEndReason`). A cancelled run can be resumed for 7 days (`resume.ts`).
 *
 * - No task merged: the run ends `cancelled` now, refunded (`isRefunded`); `endRun` withdraws
 *   the open questions and destroys every sandbox of the run, and the runner gets `shutdown`.
 * - A task merged: the open questions are withdrawn, the run moves to `opening_prs` (the
 *   `run.status` event has `cancelRequested: true` and the slices still open, `openSlices`),
 *   every live slice sandbox and the main sandbox get `cancel`: they stop, bundle the merged
 *   work and report it. Slices that hadn't started are skipped, demo sandboxes that haven't
 *   reported are destroyed (their slice publishes with "No demo"). `publish_slice` publishes
 *   the passed slices as usual and an unfinished slice's merged tasks as one draft PR; the run
 *   ends `cancelled` (charged) once nothing is left to publish (`settlePublishedRun`).
 * - A task merged while the run is `recovering` (no live sandbox): the same move to
 *   `opening_prs`. The next sandbox restores the checkpoint, skips sign-in and any further
 *   work (`cancelRequested` in its config) and publishes the merged work as drafts.
 * - Already `opening_prs`: the cancel is recorded, so the run ends `cancelled` once its
 *   publishes are done.
 * - Waiting for GitHub (`waiting_for_github`): the run ends `cancelled` and refunded; nothing
 *   more is published (the PRs already open stay).
 * - Queued (`queued`, R5): the run ends `cancelled` at once, refunded; it never had a sandbox.
 *
 * Every cancel marks the run's pending sandbox requests `cancelled_at` (R5), so a later grant
 * creates nothing for them; only a run that still publishes keeps its main sandbox's request.
 */

export const runAlreadyEnded = () =>
  new AppError(409, 'run_already_ended', 'This run already ended.');

/** Why a slice that hadn't started has no PR on a cancelled run. */
export const CANCELLED_BEFORE_START =
  'The run was cancelled before the slice started.';

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);
const LIVE = new Set(['creating', 'running', 'paused']);

export async function cancelRun(
  deps: Deps,
  userId: string,
  apiId: string,
): Promise<RunDetail> {
  let runId: string;
  try {
    runId = fromApiId('run', apiId);
  } catch {
    throw runNotFound(apiId);
  }

  await withTx(deps.db, async (tx) => {
    // The run first, then its sandboxes (R2 lock order: run → sandbox → questions).
    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for('update');
    if (!run || run.userId !== userId) throw runNotFound(apiId);
    if (!(await stopRun(tx, deps, run, 'user_cancelled')))
      throw runAlreadyEnded();
  });

  return getRunDetail(deps, userId, apiId);
}

/**
 * The AI provider stayed unavailable (`ai_unavailable` from any sandbox, R4.4): the run stops as
 * a cancel does and ends `cancelled` / `ai_unavailable`. A second one (another sandbox), one on a
 * run already cancelled or ended, and one on a run waiting for GitHub (its work is over) change
 * nothing. Returns whether the run was stopped.
 */
export async function stopRunForAi(
  tx: Tx,
  deps: Deps,
  runId: string,
): Promise<boolean> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  if (!run || run.cancelRequestedAt || !ACTIVE.has(run.status)) return false;
  return stopRun(tx, deps, run, 'ai_unavailable');
}

/**
 * The user ran out of hours (the watchdog, `deadlines/compute.ts`): stops the already locked
 * `run` as a cancel does and ends it `cancelled` / `out_of_hours`, not refunded. Counting stops
 * at once. Nothing changes on a run already cancelled or ended. Returns whether it was stopped.
 */
export async function stopRunForHours(
  tx: Tx,
  deps: Deps,
  run: typeof runs.$inferSelect,
): Promise<boolean> {
  if (run.cancelRequestedAt || !ACTIVE.has(run.status)) return false;
  await stopCounting(tx, run.id, deps.clock.now());
  return stopRun(tx, deps, run, 'out_of_hours');
}

/**
 * Stops the locked run (`cancelRun`, `stopRunForAi`, `stopRunForHours`) with `reason`. Returns false when the run
 * already ended.
 */
async function stopRun(
  tx: Tx,
  deps: Deps,
  run: typeof runs.$inferSelect,
  reason: CancelReason,
): Promise<boolean> {
  const runId = run.id;
  const now = deps.clock.now();
  // Next to `cancelRequested: true` on the cancel's event: how the run ends once published.
  const reasonData = reason === 'user_cancelled' ? {} : { endReason: reason };
  // Waiting for GitHub: the work is over and nothing more is published; refunded. Queued: the run
  // never had a sandbox; it leaves the queue (`endRun` cancels its requests).
  if (run.status === 'waiting_for_github' || run.status === 'queued') {
    await endRun(tx, deps, runId, {
      status: 'cancelled',
      endReason: reason,
      refund: reason !== 'out_of_hours',
      patch: { cancelRequestedAt: now },
    });
    deps.logger.info(
      { runId, reason },
      run.status === 'queued'
        ? 'queued run cancelled'
        : 'run cancelled while waiting for GitHub',
    );
    return true;
  }
  if (!ACTIVE.has(run.status)) return false;

  const [main] = await tx
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')))
    .orderBy(desc(sandboxes.generation))
    .limit(1)
    .for('update');
  const mainLive = Boolean(main && LIVE.has(main.status) && !main.destroyedAt);

  if (run.status === 'opening_prs') {
    // Already wrapping up: the publishes go on, and the run ends `cancelled` after them.
    if (!run.cancelRequestedAt) {
      await tx
        .update(runs)
        .set({ cancelRequestedAt: now, updatedAt: now })
        .where(eq(runs.id, runId));
      await appendRunEvent(tx, {
        runId,
        type: 'run.cancel_requested',
        data: { cancelRequested: true, ...reasonData },
      });
      await withdrawQuestions(tx, runId);
      await cancelPendingRequests(tx, deps, runId, { keepMain: true });
      await stopDemosForCancel(tx, deps, runId);
      await settlePublishedRun(tx, deps, runId);
    }
    deps.logger.info(
      { runId, reason },
      'cancel while wrapping up: the run ends cancelled after its PRs',
    );
    return true;
  }

  const [merged] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.runId, runId), eq(tasks.state, 'merged')))
    .limit(1);
  const sliceRows = await tx
    .select()
    .from(slices)
    .where(eq(slices.runId, runId))
    .for('update');
  const sliced = sliceRows.length > 0 && buildsInSliceSandboxes(run);
  const sliceSandboxes = sliced ? await liveSliceSandboxes(tx, runId) : [];
  // Recovering: the lost sandbox's next generation is on its way. It restores the checkpoint
  // with the merged work, sees the cancel (`cancelRequested` in its config) and publishes it.
  const recovering = run.status === 'recovering';
  // A sliced run's merged work is in its slices (sandboxes, bundles, PRs); an unsliced one's
  // only in the main sandbox.
  const workReachable = sliced || mainLive || recovering;

  if (!merged || !workReachable) {
    await endRun(tx, deps, runId, {
      status: 'cancelled',
      endReason: reason,
      patch: { cancelRequestedAt: now },
    });
    await shutDownSandboxes(tx, runId);
    deps.logger.info({ runId, reason }, 'run cancelled, nothing to publish');
    return true;
  }

  await withdrawQuestions(tx, runId);
  // No slice or demo sandbox starts any more; a recovering run's next main sandbox publishes.
  await cancelPendingRequests(tx, deps, runId, { keepMain: true });
  const open = sliceRows.filter((s) =>
    ['pending', 'running', 'testing', 'recovering'].includes(s.state),
  );
  await moveRun(
    tx,
    runId,
    'opening_prs',
    { cancelRequestedAt: now },
    {
      logger: deps.logger,
      now,
      eventData: {
        cancelRequested: true,
        ...reasonData,
        ...(open.length > 0 ? { openSlices: open.map((s) => s.seq) } : {}),
      },
    },
  );

  if (sliced) {
    const building = new Set(sliceSandboxes.map((s) => s.sliceId));
    // A slice with no live sandbox can't wrap up: it is skipped (its checkpoint stays for a resume).
    for (const s of open)
      if (!building.has(s.id))
        await skipSlice(tx, deps, runId, s, CANCELLED_BEFORE_START);
    for (const s of sliceSandboxes) {
      await sendCommand(tx, runId, 'cancel', {}, s.id);
      if (s.status === 'paused') await resumeSandbox(tx, deps, runId, s.id);
    }
    if (mainLive) await sendCommand(tx, runId, 'cancel', {}, main!.id);
    await stopDemosForCancel(tx, deps, runId);
    // Nothing was building: the publishes that are left end the run.
    await settlePublishedRun(tx, deps, runId);
  } else {
    // A Codex subscription run's main sandbox wraps up only the slice it is building.
    for (const s of open)
      if (s.state === 'pending')
        await skipSlice(tx, deps, runId, s, CANCELLED_BEFORE_START);
    await sendCommand(tx, runId, 'cancel', {});
    if (main?.status === 'paused') {
      // The runner is frozen: it gets the command once the sandbox is resumed.
      await deps.jobs.add(
        tx,
        'resume_sandbox',
        { runId },
        { jobKey: `resume_sandbox:${runId}` },
      );
    }
    if (sliceRows.length > 0) {
      await stopDemosForCancel(tx, deps, runId);
      // Nothing was building: the publishes that are left end the run.
      await settlePublishedRun(tx, deps, runId);
    }
  }
  deps.logger.info(
    { runId, slices: sliceSandboxes.length, reason },
    'run cancelled, publishing the finished work',
  );
  return true;
}

async function withdrawQuestions(tx: Tx, runId: string): Promise<void> {
  await tx
    .update(questions)
    .set({ status: 'withdrawn' })
    .where(and(eq(questions.runId, runId), eq(questions.status, 'open')));
}

/** A paused slice sandbox gets its `cancel` once it is resumed. */
async function resumeSandbox(
  tx: Tx,
  deps: Pick<Deps, 'jobs'>,
  runId: string,
  sandboxId: string,
): Promise<void> {
  await deps.jobs.add(
    tx,
    'resume_sandbox',
    { runId, sandboxId },
    { jobKey: `resume_sandbox:${sandboxId}` },
  );
}

import {
  ACTIVE_RUN_STATUSES,
  runs,
  sandboxes,
  tasks,
  type RunStatus,
  type Tx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, desc, eq, inArray, isNull, notInArray, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { appendRunEvent } from '../events/service.js';
import { syncRunAiWait } from '../runs/ai-wait.js';
import { notify } from '../notifications/service.js';
import { closeStretch } from '../runs/compute.js';
import { endRun } from '../runs/service.js';
import { moveRun } from '../runs/state.js';
import { pauseSliceSandboxes } from './pause-jobs.js';
import type { RunRow } from './service.js';
import { buildsInSliceSandboxes, usesLoginRelay } from './slice-mode.js';
import { queueGrant, requestSandbox } from './admission.js';

/**
 * Recovery after a sandbox failure (PRD 7.13, architecture 5.8). The watchdog (R5) finds
 * sandboxes that stopped reporting; `recoverRun` marks the main
 * sandbox `lost` (its run token stops working), restarts the in-progress tasks and queues the
 * next generation, which restores the latest checkpoint. Recoveries aren't charged.
 */

export type RecoveryReason =
  | 'sandbox_lost'
  | 'sandbox_unresponsive'
  | 'runner_error'
  | 'no_worker'
  /** The sandbox reached its 48 h lifetime (PRD R3): the watchdog destroyed it. */
  | 'lifetime';

export const RECOVERY_FAILED_DETAIL =
  "The run's workspace failed twice and couldn't be recovered.";

export const SIGN_IN_AGAIN_TEXT = 'Sign in again to continue your run';

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);
const IN_PROGRESS = ['running', 'validating', 'merging'] as const;

type RecoveryDeps = Pick<Deps, 'jobs' | 'clock' | 'logger' | 'config'>;

/**
 * Recovers the run from a failure of its newest sandbox, in the caller's transaction. Does
 * nothing when the run ended, or when `generation` (if given) isn't the run's newest sandbox
 * or that sandbox is already `lost` or `destroyed`, so repeated checks are harmless. A run
 * already `recovering` whose new sandbox never came up counts as a failed recovery.
 */
export async function recoverRun(
  tx: Tx,
  deps: RecoveryDeps,
  runId: string,
  reason: RecoveryReason,
  generation?: number,
  /** The runner's error, kept as the end cause when this was the last recovery. */
  cause?: string,
): Promise<{ recovered: boolean; failed: boolean }> {
  const none = { recovered: false, failed: false };
  // Lock order: run → sandbox.
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  const [sandbox] = await tx
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')))
    .orderBy(desc(sandboxes.generation))
    .limit(1)
    .for('update');
  if (!run || !sandbox || !ACTIVE.has(run.status)) return none;
  if (generation !== undefined && sandbox.generation !== generation)
    return none;
  // `no_worker`: the sandbox was destroyed with nothing queued, so a replacement is the way out.
  if (
    reason !== 'no_worker' &&
    (sandbox.status === 'lost' || sandbox.status === 'destroyed')
  )
    return none;
  if (reason === 'no_worker' && sandbox.status === 'lost') return none;
  // Already recovering: only a new sandbox that never came up is a failure to handle here.
  if (run.status === 'recovering' && sandbox.lastSeenAt !== null) return none;

  const now = deps.clock.now();
  await tx
    .update(sandboxes)
    .set({ status: 'lost', updatedAt: now })
    .where(eq(sandboxes.id, sandbox.id));
  // Its slot of the sandbox cap is free.
  await queueGrant(tx, deps);
  // A lost sandbox doesn't keep the run waiting for the AI provider.
  if (sandbox.waitingForAiSince) await syncRunAiWait(tx, runId, now);
  await deps.jobs.add(
    tx,
    'destroy_sandbox',
    { runId, generation: sandbox.generation, sandboxId: sandbox.id, reason: 'replaced' },
    { jobKey: `destroy_sandbox:${runId}:${sandbox.generation}` },
  );
  await appendRunEvent(tx, {
    runId,
    type: 'sandbox.lost',
    data: { generation: sandbox.generation, reason },
  });

  // Compute counts only up to the sandbox's last report: time lost to our failure isn't charged.
  if (run.computeCountingSince) {
    const until = sandbox.lastSeenAt ?? run.computeCountingSince;
    const usedMs = await closeStretch(tx, run, until, now);
    await appendRunEvent(tx, {
      runId,
      type: 'compute.paused',
      data: { usedMs },
    });
  }

  // A slice's tasks belong to its own sandbox (R4), which carries on: when slices build in their
  // own sandboxes, only tasks of no slice went with the main sandbox.
  const mainOnly = buildsInSliceSandboxes(run);
  // Before the give-up check: a run that ends `failed` keeps true task states for a continuation.
  await resetLostMerges(
    tx,
    {
      runId,
      saved: run.checkpointRef ? run.checkpointMergedTaskIds : null,
      mainOnly,
    },
    now,
  );

  // Replacements are counted per sandbox job (R3): the row carries its restarts.
  if (sandbox.restarts >= deps.config.MAX_RECOVERIES) {
    await endRun(tx, deps, runId, {
      status: 'failed',
      endReason: 'internal_error',
      detailContext: { cause: RECOVERY_FAILED_DETAIL },
      patch: { endKind: 'ours', endCause: cause ?? RECOVERY_FAILED_DETAIL },
    });
    await notify(tx, deps, {
      userId: run.userId,
      kind: 'run_failed',
      runId,
      dedupeKey: `run_failed:${runId}`,
      text: `${run.title}: the run failed because of a problem on our side. Its hours are refunded.`,
      href: `/runs/${toApiId('run', runId)}`,
    });
    deps.logger.warn(
      { runId, sandboxId: sandbox.id, generation: sandbox.generation, reason },
      'recovery failed, run ended',
    );
    return { recovered: false, failed: true };
  }

  await tx
    .update(runs)
    .set({ recoveryCount: run.recoveryCount + 1, updatedAt: now })
    .where(eq(runs.id, runId));
  await tx
    .update(tasks)
    .set({
      state: 'not_started',
      attempt: sql`${tasks.attempt} + 1`,
      activity: null,
      startedAt: null,
      longWarnedAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(tasks.runId, runId),
        inArray(tasks.state, [...IN_PROGRESS]),
        mainOnly ? isNull(tasks.sliceId) : undefined,
      ),
    );
  // The login relay went with the main sandbox (R6): the slice sandboxes wait, paused, until a new
  // one signed in and opened its tunnel (`resumeSliceSandboxes`).
  if (usesLoginRelay(run)) await pauseSliceSandboxes(tx, deps, runId);
  // `opening_prs` has no move to `recovering` (RUN_TRANSITIONS): the replacement sandbox publishes.
  if (run.status !== 'recovering' && run.status !== 'opening_prs') {
    await moveRun(
      tx,
      runId,
      'recovering',
      { resumeStatus: run.status },
      {
        logger: deps.logger,
        now,
        eventData: { resumeStatus: run.status, reason },
      },
    );
  }
  const next = sandbox.generation + 1;
  await requestSandbox(
    tx,
    deps,
    'recovery',
    { runId, generation: next },
    { jobKey: `create_sandbox:${runId}:${next}` },
  );
  deps.logger.warn(
    {
      runId,
      sandboxId: sandbox.id,
      job: 'main',
      lostGeneration: sandbox.generation,
      generation: next,
      reason,
      cause: cause ?? null,
    },
    'recovering run',
  );
  return { recovered: true, failed: false };
}

/**
 * The checkpoint is the truth after a failure: the new sandbox has only what it holds. A task
 * reported `merged` after the last checkpoint was saved lost its work with the sandbox, so it
 * goes back to `not_started` (next attempt) and runs again. `saved` is the checkpoint's merged
 * task ids; `null` means no usable checkpoint: nothing happens for a run (the main sandbox starts
 * over), but every merge of a slice (`sliceId`) is lost, since its replacement starts from the base.
 */
export async function resetLostMerges(
  tx: Tx,
  scope: {
    runId: string;
    saved: string[] | null;
    sliceId?: string;
    /** Only tasks of no slice (the main sandbox's): the slices' own sandboxes keep theirs. */
    mainOnly?: boolean;
  },
  now: Date,
): Promise<void> {
  const { runId, saved, sliceId, mainOnly } = scope;
  if (!saved && !sliceId) return;
  const reset = await tx
    .update(tasks)
    .set({
      state: 'not_started',
      attempt: sql`${tasks.attempt} + 1`,
      activity: null,
      startedAt: null,
      longWarnedAt: null,
      finishedAt: null,
      // The lost merge's diff isn't on the branch any more.
      linesAdded: 0,
      linesDeleted: 0,
      diffFiles: [],
      updatedAt: now,
    })
    .where(
      and(
        eq(tasks.runId, runId),
        eq(tasks.state, 'merged'),
        sliceId ? eq(tasks.sliceId, sliceId) : undefined,
        mainOnly && !sliceId ? isNull(tasks.sliceId) : undefined,
        saved && saved.length > 0
          ? notInArray(tasks.engineTaskId, saved)
          : undefined,
      ),
    )
    .returning({ id: tasks.id });
  for (const t of reset) {
    await appendRunEvent(tx, {
      runId,
      taskId: t.id,
      type: 'task.state',
      data: { from: 'merged', to: 'not_started' },
    });
  }
}

/* ---------------- Coming back after a recovery ---------------- */

/** Statuses in the order a run goes through them, for picking where a recovered run resumes. */
const ORDER: RunStatus[] = [
  'setting_up',
  'planning',
  'waiting_for_you',
  'running',
  'opening_prs',
];

/**
 * Moves a recovered run from `recovering` (or `signing_in` after a recovery) to where it
 * resumes: the status it had before the recovery (`runs.resume_status`), but no later than the
 * phase its checkpoint was saved in, and from the start (`setting_up`) when there's no
 * checkpoint (the runner starts over). `RUN_TRANSITIONS` has no move into `waiting_for_you`
 * from these, so a run that waited for approval resumes in `planning`; the runner asks again
 * and `question_opened` moves it back. `patch` is written with the move.
 */
export async function resumeRecoveredRun(
  tx: Tx,
  deps: Pick<Deps, 'logger'>,
  run: RunRow,
  now: Date,
  patch: Partial<typeof runs.$inferInsert> = {},
): Promise<RunStatus> {
  const before = run.resumeStatus;
  let to: RunStatus = 'setting_up';
  if (run.checkpointRef && before && ORDER.includes(before)) {
    to = before;
    const phase = run.checkpointPhase as RunStatus | null;
    if (
      phase &&
      ORDER.includes(phase) &&
      ORDER.indexOf(phase) < ORDER.indexOf(before)
    )
      to = phase;
  }
  // Waiting on approval (planning) resumes in `planning`; waiting with every task blocked (running) in `running`.
  if (to === 'waiting_for_you')
    to = run.checkpointPhase === 'running' ? 'running' : 'planning';
  await moveRun(tx, run.id, to, patch, { logger: deps.logger, now });
  return to;
}

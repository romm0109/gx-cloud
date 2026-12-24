import {
  ACTIVE_RUN_STATUSES,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  tasks,
  type Tx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, inArray, isNotNull, isNull, notInArray, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { finishSlicedRun } from '../../runner-api/handlers/slice-finished.js';
import { appendRunEvent } from '../events/service.js';
import { notify } from '../notifications/service.js';
import { lastReportOf, stopCounting, syncSliceCounting } from '../runs/compute.js';
import { appendProgress, endRun } from '../runs/service.js';
import { demoAttemptOver, failedDemoView } from './demo-jobs.js';
import { githubWaitFor } from '../prs/repo-access-lost.js';
import { queuePublishSlice } from '../prs/slice-publish.js';
import { holdBuildForGitHub, holdSliceForGitHub } from './github-wait.js';
import { RECOVERY_FAILED_DETAIL, resetLostMerges, type RecoveryReason } from './recovery.js';
import {
  anySliceBuilding,
  destroySandboxRow,
  liveSliceSandboxes,
  scheduleSlices,
  skipDescendants,
  slicesLeft,
} from './slice-jobs.js';
import { queueGrant, requestSandbox, type AdmissionDeps } from './admission.js';

/**
 * Replacing a slice sandbox (R5). The watchdog kills the sandbox that tripped and
 * creates a replacement that restores the slice's latest checkpoint, `restarts + 1`. A demo
 * sandbox isn't replaced: its loss is a failed demo attempt (`demoAttemptOver`, R13). The slice
 * shows `recovering` meanwhile; the run stays `running`. After `MAX_RECOVERIES` replacements the
 * slice fails as ours: the tasks merged in its last checkpoint become a draft PR, its children are
 * skipped, and once no slice is left to build the run ends `partial` (some work is published) or
 * `failed` (there is none), refunded either way. While GitHub access is
 * revoked, or we lost access to the repo (R4.5), the sandbox can't download the repo: the slice
 * waits for GitHub instead of being replaced (`holdSliceForGitHub`), and no recovery is counted.
 */

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);
const IN_PROGRESS = ['running', 'validating', 'merging'] as const;

/** A one-slice run is a plain run: no slice wording (R8). */
export const sliceFailedOnOurSide = (seq: number, plain = false) =>
  `${plain ? 'The build' : `Slice ${seq}`} failed because of a problem on our side.`;

export type ReplaceResult = 'none' | 'replaced' | 'held' | 'failed';

type ReplaceDeps = Pick<Deps, 'jobs' | 'clock' | 'logger' | 'config'>;

/**
 * Replaces the slice sandbox `sandboxId` (a demo sandbox: fails its attempt), in the caller's transaction. Does nothing
 * (`none`) when the run ended, the sandbox was already marked `lost`, a newer one exists, or its
 * slice is settled, so repeated checks are harmless. `no_worker` also accepts a `destroyed` sandbox.
 */
export async function replaceSandbox(
  tx: Tx,
  deps: ReplaceDeps,
  sandboxId: string,
  reason: RecoveryReason,
  /** The watchdog check that tripped (a demo sandbox's failure says why). */
  failedCheck = 'exited',
): Promise<ReplaceResult> {
  // Lock order: run → sandbox. A sandbox never changes its run.
  const [peek] = await tx
    .select({ runId: sandboxes.runId })
    .from(sandboxes)
    .where(eq(sandboxes.id, sandboxId));
  if (!peek) return 'none';
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, peek.runId))
    .for('update');
  const [sandbox] = await tx
    .select()
    .from(sandboxes)
    .where(eq(sandboxes.id, sandboxId))
    .for('update');
  if (!sandbox || sandbox.job === 'main' || !sandbox.sliceId) return 'none';
  if (!run || !ACTIVE.has(run.status)) return 'none';
  // `no_worker` also finds the sandbox of a replacement that never got queued: it is `lost` already.
  if (sandbox.status === 'lost' && reason !== 'no_worker') return 'none';
  if (sandbox.status === 'destroyed' && reason !== 'no_worker') return 'none';
  const [newer] = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, sandbox.runId),
        eq(sandboxes.job, sandbox.job),
        eq(sandboxes.sliceId, sandbox.sliceId),
        sql`${sandboxes.generation} > ${sandbox.generation}`,
      ),
    )
    .limit(1);
  if (newer) return 'none';
  const [slice] = await tx
    .select()
    .from(slices)
    .where(eq(slices.id, sandbox.sliceId))
    .for('update');
  if (!slice) return 'none';
  // The slice waits for GitHub: reconnecting starts it again (`restartHeldSlices`), nothing else.
  if (slice.githubHeldAt) return 'none';
  const runId = run.id;
  const now = deps.clock.now();

  // Kill it: no further check runs on a `lost` sandbox, and its run token stops working.
  await destroySandboxRow(tx, deps, sandbox, 'replaced');
  await tx
    .update(sandboxes)
    .set({ status: 'lost', updatedAt: now })
    .where(eq(sandboxes.id, sandbox.id));
  // Its slot of the sandbox cap is free.
  await queueGrant(tx, deps);
  await appendRunEvent(tx, {
    runId,
    type: 'sandbox.lost',
    data: {
      generation: sandbox.generation,
      job: sandbox.job,
      sliceSeq: slice.seq,
      reason,
    },
  });

  // A lost demo sandbox is a failed demo attempt: retried once in a new one, then "No demo".
  if (sandbox.job === 'demo') {
    const outcome = await demoAttemptOver(tx, deps, sandbox, failedDemoView(failedCheck));
    return outcome === 'retried'
      ? 'replaced'
      : outcome === 'ignored' || outcome === 'held'
        ? 'none'
        : 'failed';
  }
  // Compute counts only up to the last report of a slice sandbox: time lost to our failure isn't
  // charged. Another slice still builds: it goes on counting.
  if (!(await anySliceBuilding(tx, runId)))
    await stopCounting(tx, runId, now, (await lastReportOf(tx, runId, 'slice')) ?? sandbox.createdAt);
  if (slice.state === 'skipped') return 'none';
  // The sandbox died after the slice's bundle was saved but before `slice_finished`: nothing is
  // lost, the slice is over and the run goes on without a replacement.
  if (slice.state === 'passed' && (await bundlesSaved(tx, slice.id))) {
    await syncSliceCounting(tx, runId, now);
    await scheduleSlices(tx, deps, runId);
    await settleSlicedRun(tx, deps, runId);
    return 'none';
  }

  // The slice's checkpoint is the truth: a merge reported after it was saved is lost with the sandbox.
  await resetLostMerges(
    tx,
    { runId, saved: slice.checkpointRef ? slice.checkpointMergedTaskIds : null, sliceId: slice.id },
    now,
  );

  // GitHub refused the user's token, or we lost access to the repo (R4.5): a replacement couldn't
  // download the repo either. The slice waits for GitHub, and the run too once nothing else builds.
  const wait = await githubWaitFor(tx, run);
  if (wait) {
    await holdSliceForGitHub(tx, deps, run, slice, wait.lost);
    await settleSlicedRun(tx, deps, runId);
    return 'held';
  }

  if (sandbox.restarts >= deps.config.MAX_RECOVERIES) {
    await failSlice(tx, deps, run, slice, now);
    return 'failed';
  }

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
        eq(tasks.sliceId, slice.id),
        inArray(tasks.state, [...IN_PROGRESS]),
      ),
    );
  await tx
    .update(slices)
    .set({ state: 'recovering', updatedAt: now })
    .where(eq(slices.id, slice.id));
  await appendRunEvent(tx, {
    runId,
    type: 'slice.state',
    data: { sliceSeq: slice.seq, from: slice.state, to: 'recovering' },
  });
  const [{ n } = { n: 0 }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(slices)
    .where(eq(slices.runId, runId));
  // A one-slice run is a plain run: no slice wording (R8).
  await appendProgress(tx, runId, n === 1 ? 'Recovering the build' : `Recovering slice ${slice.seq}`);
  await queueReplacement(tx, deps, sandbox, slice.id);
  deps.logger.warn(
    {
      runId,
      sliceSeq: slice.seq,
      sliceId: slice.id,
      sandboxId: sandbox.id,
      job: sandbox.job,
      generation: sandbox.generation,
      reason,
      check: failedCheck,
    },
    'recovering slice',
  );
  return 'replaced';
}

async function queueReplacement(
  tx: Tx,
  deps: AdmissionDeps,
  sandbox: { runId: string; generation: number; job: string; sliceId: string | null },
  sliceId: string,
): Promise<void> {
  const next = sandbox.generation + 1;
  await requestSandbox(
    tx,
    deps,
    'recovery',
    { runId: sandbox.runId, generation: next, job: sandbox.job as 'slice' | 'demo', sliceId },
    {
      jobKey: `create_sandbox:${sandbox.runId}:${sandbox.job}:${sliceId}:${next}`,
    },
  );
}

/**
 * The slice failed as ours: its merged work is published as a draft, its children are skipped, then
 * the run ends if nothing is left to build.
 */
async function failSlice(
  tx: Tx,
  deps: ReplaceDeps,
  run: typeof runs.$inferSelect,
  slice: typeof slices.$inferSelect,
  now: Date,
): Promise<void> {
  const runId = run.id;
  const [{ n } = { n: 0 }] = await tx
    .select({ n: sql<number>`count(*)::int` })
    .from(slices)
    .where(eq(slices.runId, runId));
  const reason = sliceFailedOnOurSide(slice.seq, n === 1);
  await tx
    .update(slices)
    .set({ state: 'failed', failureReason: reason, updatedAt: now })
    .where(eq(slices.id, slice.id));
  await tx
    .update(sliceRepos)
    .set({ notDoneReason: reason })
    .where(eq(sliceRepos.sliceId, slice.id));
  await appendRunEvent(tx, {
    runId,
    type: 'slice.state',
    data: { sliceSeq: slice.seq, from: slice.state, to: 'failed', reason },
  });
  const changed = await tx
    .update(tasks)
    .set({ state: 'not_done', activity: null, finishedAt: now, updatedAt: now })
    .where(
      and(
        eq(tasks.runId, runId),
        eq(tasks.sliceId, slice.id),
        notInArray(tasks.state, ['merged', 'dropped', 'not_done']),
      ),
    )
    .returning({ id: tasks.id });
  for (const t of changed)
    await appendRunEvent(tx, {
      runId,
      taskId: t.id,
      type: 'task.state',
      data: { to: 'not_done' },
    });
  await publishCheckpoint(tx, deps, runId, slice);
  await skipDescendants(tx, deps, runId, slice.seq);
  // Marked now, so the run's end (after its PRs, when a slice passed) is refunded.
  await tx
    .update(runs)
    .set({ endKind: 'ours', endCause: reason, updatedAt: now })
    .where(eq(runs.id, runId));
  await syncSliceCounting(tx, runId, now);
  await scheduleSlices(tx, deps, runId);
  await settleSlicedRun(tx, deps, runId, reason);
}

/**
 * No sandbox is left to bundle a failed slice's merged tasks, but its last checkpoint holds them:
 * each repo with a merged task is published from it as a draft PR (`publishSlice` takes the slice's
 * branch out of the archive).
 */
async function publishCheckpoint(
  tx: Tx,
  deps: ReplaceDeps,
  runId: string,
  slice: typeof slices.$inferSelect,
): Promise<void> {
  if (!slice.checkpointRef) return;
  const queued = await tx
    .update(sliceRepos)
    .set({ bundleKey: slice.checkpointRef, publishState: 'pending', publishError: null })
    .where(
      and(
        eq(sliceRepos.sliceId, slice.id),
        isNull(sliceRepos.publishState),
        inArray(
          sliceRepos.runRepoId,
          tx
            .select({ id: tasks.runRepoId })
            .from(tasks)
            .where(and(eq(tasks.sliceId, slice.id), eq(tasks.state, 'merged'))),
        ),
      ),
    )
    .returning({ id: sliceRepos.id });
  if (queued.length > 0) await queuePublishSlice(tx, deps, runId, slice.seq);
}

/** Whether every repo of the slice that changed something has its bundle in storage. */
async function bundlesSaved(tx: Tx, sliceId: string): Promise<boolean> {
  const rows = await tx.select().from(sliceRepos).where(eq(sliceRepos.sliceId, sliceId));
  return rows.length > 0 && rows.every((r) => r.bundleKey !== null || r.publishState === null);
}

/**
 * When no slice is left to build and none has a live sandbox, the run's end follows: its PRs open
 * (`finishSlicedRun`) when some slice passed or left merged work, else it ends `failed` as ours,
 * refunded.
 */
export async function settleSlicedRun(
  tx: Tx,
  deps: ReplaceDeps,
  runId: string,
  cause = 'No slice could be built because of a problem on our side.',
): Promise<void> {
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
  if (!run || run.status !== 'running') return;
  const reason = cause;
  if (await slicesLeft(tx, runId)) {
    // What's left may only wait for GitHub: the run waits for it too.
    await holdBuildForGitHub(tx, deps, runId);
    return;
  }
  if ((await liveSliceSandboxes(tx, runId)).length > 0) return;

  const all = await tx.select().from(slices).where(eq(slices.runId, runId));
  const [work] = await tx
    .select({ id: sliceRepos.id })
    .from(sliceRepos)
    .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
    .where(and(eq(slices.runId, runId), isNotNull(sliceRepos.bundleKey)))
    .limit(1);
  if (work || all.some((s) => s.state === 'passed')) {
    const [sandbox] = await tx
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.runId, runId))
      .limit(1);
    const [fresh] = await tx.select().from(runs).where(eq(runs.id, runId));
    if (sandbox && fresh)
      await finishSlicedRun({ tx, deps: deps as Deps, run: fresh, sandbox });
    return;
  }
  await endRun(tx, deps, runId, {
    status: 'failed',
    endReason: 'internal_error',
    detailContext: { cause: RECOVERY_FAILED_DETAIL },
    patch: { endKind: 'ours', endCause: reason },
  });
  await notify(tx, deps, {
    userId: run.userId,
    kind: 'run_failed',
    runId,
    dedupeKey: `run_failed:${runId}`,
    text: `${run.title}: the run failed because of a problem on our side. Its hours are refunded.`,
    href: `/runs/${toApiId('run', runId)}`,
  });
}

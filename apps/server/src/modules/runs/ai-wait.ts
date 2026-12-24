import {
  ACTIVE_RUN_STATUSES,
  runs,
  sandboxes,
  slices,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, eq, inArray, isNull, min } from 'drizzle-orm';
import { startCounting, stopCounting, syncSliceCounting } from './compute.js';

/**
 * Waiting for the AI provider (R4.4): a sandbox whose provider doesn't answer (5xx, 429, network)
 * sets its `sandboxes.waiting_for_ai_since` (`ai_waiting`) and clears it when the provider answers
 * again (`ai_resumed`). The run's `runs.waiting_for_ai_since` is the earliest of its live
 * sandboxes'. While it is set compute doesn't count (as while waiting for the user) and the
 * watchdog's step limits don't run; when it clears the time spent waiting doesn't count toward
 * the step's limit.
 */

const LIVE = ['creating', 'running', 'paused'] as const;
const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);

/**
 * Sets the run's `waiting_for_ai_since` to the earliest of its live sandboxes' (not destroyed,
 * creating, running or paused), null when none waits. Call it after a sandbox's own value changed
 * or after a sandbox was destroyed, lost or replaced (a dead sandbox doesn't keep the run waiting).
 * When the run starts waiting, compute stops; when it stops waiting, the step's clock moves
 * forward by the wait and compute counts again by the usual rule. Locks the run.
 */
export async function syncRunAiWait(
  tx: Tx,
  runId: string,
  now: Date,
): Promise<{ waitingSince: Date | null; changed: boolean }> {
  const [run] = await tx
    .select({
      status: runs.status,
      waitingForAiSince: runs.waitingForAiSince,
      stepStartedAt: runs.stepStartedAt,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  if (!run) return { waitingSince: null, changed: false };
  const [row] = await tx
    .select({ since: min(sandboxes.waitingForAiSince) })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        inArray(sandboxes.status, [...LIVE]),
        isNull(sandboxes.destroyedAt),
      ),
    );
  const since = row?.since ? new Date(row.since) : null;
  const before = run.waitingForAiSince;
  if ((before?.getTime() ?? null) === (since?.getTime() ?? null))
    return { waitingSince: since, changed: false };

  const active = ACTIVE.has(run.status);
  // The wait is over: the step's limits count from where they were when it began.
  const waitedMs = before && !since ? Math.max(0, now.getTime() - before.getTime()) : 0;
  const stepStartedAt =
    waitedMs > 0 && active && run.stepStartedAt
      ? // `running`'s limit is about progress: it counts from the end of the wait.
        run.status === 'running'
        ? now
        : new Date(run.stepStartedAt.getTime() + waitedMs)
      : undefined;
  await tx
    .update(runs)
    .set({
      waitingForAiSince: since,
      ...(stepStartedAt ? { stepStartedAt } : {}),
      updatedAt: now,
    })
    .where(eq(runs.id, runId));
  if (!active) return { waitingSince: since, changed: true };
  if (since) await stopCounting(tx, runId, now);
  else await countAgain(tx, runId, run.status, now);
  return { waitingSince: since, changed: true };
}

/**
 * After a wait for the AI or for the user: a sliced run counts while a slice builds in a live
 * sandbox (not while its sandbox waits for a slot), any other while `running`.
 */
export async function countAgain(
  tx: Tx,
  runId: string,
  status: string,
  now: Date,
): Promise<void> {
  if (status !== 'running') return;
  const [slice] = await tx
    .select({ id: slices.id })
    .from(slices)
    .where(eq(slices.runId, runId))
    .limit(1);
  if (slice) await syncSliceCounting(tx, runId, now);
  else await startCounting(tx, runId, now);
}

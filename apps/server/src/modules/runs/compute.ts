import {
  runs,
  sandboxes,
  slices,
  users,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, eq, max } from 'drizzle-orm';
import { appendRunEvent } from '../events/service.js';
import { anySliceBuilding } from '../sandboxes/slice-jobs.js';
import { buildsInMainSandbox } from '../sandboxes/slice-mode.js';
import { balanceOf } from '../usage/balance.js';
import { recordStretch } from '../usage/hours.js';

/**
 * Compute (PRD 5, 7.11): the time a run spends working. `runs.compute_used_ms` holds what
 * was counted so far and `runs.compute_counting_since` when the current stretch began (null
 * while the run waits for the user or its work is over). Callers already hold the run lock.
 */

type ComputeColumns = {
  computeUsedMs: number;
  computeCountingSince: Date | null;
};

/** The compute used up to `now`, including the stretch counting now. */
export function computeUsedMs(run: ComputeColumns, now: Date): number {
  const counting = run.computeCountingSince
    ? Math.max(0, now.getTime() - run.computeCountingSince.getTime())
    : 0;
  return run.computeUsedMs + counting;
}

async function columns(
  tx: Tx,
  runId: string,
): Promise<
  (ComputeColumns & { id: string; userId: string; waitingForAiSince: Date | null }) | undefined
> {
  const [row] = await tx
    .select({
      id: runs.id,
      userId: runs.userId,
      waitingForAiSince: runs.waitingForAiSince,
      computeUsedMs: runs.computeUsedMs,
      computeCountingSince: runs.computeCountingSince,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  return row;
}

/**
 * Starts counting at `now`, unless it already counts (the first `since` is kept) or the run
 * waits for the AI provider (`runs.waiting_for_ai_since`; counting starts when that clears). With no
 * hours left in the user's balance (`balanceOf`; not for `internal` users) it doesn't count and
 * returns false. The user row isn't locked: callers hold the run lock,
 * and the lock order is the user, then runs.
 */
export async function startCounting(
  tx: Tx,
  runId: string,
  now: Date,
): Promise<boolean> {
  const row = await columns(tx, runId);
  if (!row || row.computeCountingSince) return false;
  // Waiting for the AI provider (`ai-wait.ts`): nothing works, so nothing counts.
  if (row.waitingForAiSince) return false;
  const [user] = await tx
    .select({ plan: users.plan })
    .from(users)
    .where(eq(users.id, row.userId));
  // No hours left: don't count; the watchdog (`deadlines/compute.ts`) stops the run within a round.
  if (user?.plan !== 'internal') {
    const balance = await balanceOf(tx, row.userId, now);
    if (balance.leftMs <= 0) return false;
  }
  await tx
    .update(runs)
    .set({ computeCountingSince: now, updatedAt: now })
    .where(eq(runs.id, runId));
  await appendRunEvent(tx, {
    runId,
    type: 'compute.resumed',
    data: { usedMs: row.computeUsedMs },
  });
  return true;
}

/**
 * Ends the stretch counting now at `until`: adds it to `compute_used_ms`, records it in the
 * day's working hours (`usage_days`) and clears `compute_counting_since`. Returns the new
 * `compute_used_ms`; a no-op (the stored value) when the run isn't counting.
 */
export async function closeStretch(
  tx: Tx,
  run: ComputeColumns & { id: string; userId: string },
  until: Date,
  /** `updated_at`; `until` unless the stretch ended before now. */
  now: Date = until,
): Promise<number> {
  const since = run.computeCountingSince;
  if (!since) return run.computeUsedMs;
  const usedMs = computeUsedMs(run, until);
  await recordStretch(tx, { userId: run.userId, runId: run.id }, since, until);
  await tx
    .update(runs)
    .set({ computeUsedMs: usedMs, computeCountingSince: null, updatedAt: now })
    .where(eq(runs.id, run.id));
  return usedMs;
}

/** When a sandbox of the run (of `job`, when given) last reported; null when none ever did. */
export async function lastReportOf(
  tx: Tx,
  runId: string,
  job?: 'slice',
): Promise<Date | null> {
  const [row] = await tx
    .select({ at: max(sandboxes.lastSeenAt) })
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), job ? eq(sandboxes.job, job) : undefined));
  return row?.at ?? null;
}

/**
 * Adds the stretch counting now to `compute_used_ms` and stops counting. A no-op when not counting.
 * `until`: when the work stopped, if that was before `now`.
 */
export async function stopCounting(
  tx: Tx,
  runId: string,
  now: Date,
  until: Date = now,
): Promise<boolean> {
  const row = await columns(tx, runId);
  if (!row || !row.computeCountingSince) return false;
  const usedMs = await closeStretch(tx, row, until, now);
  await appendRunEvent(tx, { runId, type: 'compute.paused', data: { usedMs } });
  return true;
}

/**
 * A sliced run counts compute while at least one slice sandbox is in its build/test step (R9):
 * counting starts with the first and stops when none is left. Call it after a slice or its sandbox
 * changed state. A no-op on a run that isn't `running`; it doesn't start while the run waits for
 * the AI provider (`startCounting`).
 */
export async function syncSliceCounting(
  tx: Tx,
  runId: string,
  now: Date,
): Promise<void> {
  const [run] = await tx
    .select({ status: runs.status, provider: runs.provider, accessMode: runs.accessMode })
    .from(runs)
    .where(eq(runs.id, runId));
  if (run?.status !== 'running') return;
  // A Codex subscription run counts while its main sandbox builds a slice (`build_slice`); one
  // without slices (an older, unsliced run) counts all of `running`.
  if (buildsInMainSandbox(run)) {
    const [slice] = await tx
      .select({ id: slices.id })
      .from(slices)
      .where(eq(slices.runId, runId))
      .limit(1);
    if (!slice || (await anySliceBuilding(tx, runId))) await startCounting(tx, runId, now);
    else await stopCounting(tx, runId, now);
    return;
  }
  // A run with no slice sandbox (an unsliced run) counts from `running` on, as it did.
  const [any] = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'slice')))
    .limit(1);
  if (!any) return;
  if (await anySliceBuilding(tx, runId)) await startCounting(tx, runId, now);
  else await stopCounting(tx, runId, now);
}

import type { FinishedSliceRepo, TaskState } from '@graph-execution-cloud/contracts';
import {
  runRepos,
  sliceRepos,
  slices,
  taskAttempts,
  tasks,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, eq, sql } from 'drizzle-orm';
import type { EventContext } from './index.js';

/**
 * Run metrics written next to other events' work (`docs/prd/eval-metrics.md`): each in its own
 * savepoint, so a failure is logged and skipped without undoing the event it rides on.
 */

/** Runs `fn` in a nested savepoint; an error is logged and swallowed. */
export async function safely(
  ctx: EventContext,
  what: string,
  fn: (tx: Tx) => Promise<void>,
): Promise<void> {
  try {
    await ctx.tx.transaction(async (sp) => fn(sp as Tx));
  } catch (err) {
    ctx.deps.logger.warn(
      { runId: ctx.run.id, err, what },
      'recording a run metric failed, skipped',
    );
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Where a metric belongs: its task, slice and run repo, each null when unknown to the run. */
export async function metricLinks(
  ctx: EventContext,
  e: { engineTaskId?: string; sliceSeq?: number; runRepoId?: string },
): Promise<{ taskId: string | null; sliceId: string | null; runRepoId: string | null }> {
  const { tx } = ctx;
  const runId = ctx.run.id;
  const [task] = e.engineTaskId
    ? await tx
        .select({ id: tasks.id, sliceId: tasks.sliceId, runRepoId: tasks.runRepoId })
        .from(tasks)
        .where(and(eq(tasks.runId, runId), eq(tasks.engineTaskId, e.engineTaskId)))
        .limit(1)
    : [];
  const [slice] =
    e.sliceSeq !== undefined
      ? await tx
          .select({ id: slices.id })
          .from(slices)
          .where(and(eq(slices.runId, runId), eq(slices.seq, e.sliceSeq)))
          .limit(1)
      : [];
  const [repo] =
    e.runRepoId && UUID_RE.test(e.runRepoId)
      ? await tx
          .select({ id: runRepos.id })
          .from(runRepos)
          .where(and(eq(runRepos.runId, runId), eq(runRepos.id, e.runRepoId)))
          .limit(1)
      : [];
  return {
    taskId: task?.id ?? null,
    sliceId: slice?.id ?? task?.sliceId ?? ctx.sandbox.sliceId ?? null,
    runRepoId: repo?.id ?? task?.runRepoId ?? null,
  };
}

const FINISHED = new Set<TaskState>(['merged', 'dropped', 'not_done']);

/**
 * One `task_attempts` row per attempt (`task_state`): `running` starts it (again, after an AI
 * outage restarted it at the same attempt), a final state ends it with its outcome.
 */
export async function recordTaskAttempt(
  ctx: EventContext,
  task: { id: string },
  attempt: number,
  to: TaskState,
): Promise<void> {
  if (to !== 'running' && to !== 'not_started' && !FINISHED.has(to)) return;
  await safely(ctx, 'task_attempt', async (tx) => {
    const now = ctx.deps.clock.now();
    const base = { runId: ctx.run.id, taskId: task.id, attempt, updatedAt: now };
    const target = [taskAttempts.taskId, taskAttempts.attempt];
    if (to === 'running')
      await tx
        .insert(taskAttempts)
        .values({ ...base, startedAt: now })
        .onConflictDoUpdate({
          target,
          set: {
            startedAt: sql`coalesce(${taskAttempts.startedAt}, ${now})`,
            finishedAt: null,
            outcome: null,
            updatedAt: now,
          },
        });
    else if (to === 'not_started')
      // A restart's next attempt: it exists from now on, and starts when it runs.
      await tx.insert(taskAttempts).values(base).onConflictDoNothing();
    else
      await tx
        .insert(taskAttempts)
        .values({ ...base, finishedAt: now, outcome: to })
        .onConflictDoUpdate({
          target,
          set: { finishedAt: now, outcome: to, updatedAt: now },
        });
  });
}

/** The attempt's failure cause and verdict (`task_failure`), kept per attempt. */
export async function recordAttemptFailure(
  ctx: EventContext,
  task: { id: string; attempt: number },
  cause: string,
  verdict: string | null,
): Promise<void> {
  await safely(ctx, 'task_attempt_failure', async (tx) => {
    const now = ctx.deps.clock.now();
    const retryVerdict = verdict as typeof taskAttempts.$inferInsert.retryVerdict;
    await tx
      .insert(taskAttempts)
      .values({
        runId: ctx.run.id,
        taskId: task.id,
        attempt: task.attempt,
        failureCause: cause,
        retryVerdict,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [taskAttempts.taskId, taskAttempts.attempt],
        set: { failureCause: cause, retryVerdict, updatedAt: now },
      });
  });
}

/** Each slice repo's changed files (`FinishedSliceRepo.files`), when the runner sent them. */
export async function recordSliceFiles(
  ctx: EventContext,
  repos: FinishedSliceRepo[],
): Promise<void> {
  const sent = repos.filter((r) => r.files !== undefined);
  if (sent.length === 0) return;
  await safely(ctx, 'slice_files', async (tx) => {
    for (const r of sent) {
      if (!UUID_RE.test(r.runRepoId)) continue;
      const [slice] = await tx
        .select({ id: slices.id })
        .from(slices)
        .where(and(eq(slices.runId, ctx.run.id), eq(slices.seq, r.sliceSeq)))
        .limit(1);
      if (!slice) continue;
      await tx
        .update(sliceRepos)
        .set({ diffFiles: r.files! })
        .where(
          and(eq(sliceRepos.sliceId, slice.id), eq(sliceRepos.runRepoId, r.runRepoId)),
        );
    }
  });
}

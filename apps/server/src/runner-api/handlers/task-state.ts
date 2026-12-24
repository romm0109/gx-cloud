import { tasks } from '@graph-execution-cloud/db';
import { redact } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import { appendRunEvent } from '../../modules/events/service.js';
import { taskTransitionAllowed } from '../../modules/runs/tasks.js';
import type { EventHandler } from './index.js';
import { findTask, runSecretValues } from './task-row.js';
import { recordTaskAttempt } from './metrics.js';

const FINISHED = new Set(['merged', 'dropped', 'not_done']);

/**
 * A task changed state. A change `TASK_TRANSITIONS` doesn't allow is logged and ignored.
 * Sets `started_at` the first time it runs, `finished_at` when it ends, and clears the
 * activity line when it leaves `running`. A retried task back to `not_started` (run-retry PRD
 * §7.4) loses its `finished_at` and keeps its `started_at` and transcript. A merged task loses
 * its failure cause.
 */
export const taskState: EventHandler<'task_state'> = async (ctx, event) => {
  const task = await findTask(ctx, event.engineTaskId, event.type);
  if (!task) return;
  const from = task.state;
  const to = event.state;
  const attempt = event.attempt ?? task.attempt;
  if (!taskTransitionAllowed(from, to, attempt > task.attempt)) {
    ctx.deps.logger.warn(
      {
        runId: ctx.run.id,
        engineTaskId: event.engineTaskId,
        from,
        to,
        attempt,
      },
      'task state change not allowed, ignored',
    );
    return;
  }
  const now = ctx.deps.clock.now();
  const summary =
    event.summary == null
      ? undefined
      : redact(event.summary, await runSecretValues(ctx));
  await ctx.tx
    .update(tasks)
    .set({
      state: to,
      attempt,
      ...(summary !== undefined ? { summary } : {}),
      ...(to === 'running' && !task.startedAt ? { startedAt: now } : {}),
      ...(FINISHED.has(to)
        ? { finishedAt: now }
        : to === 'running' || to === 'not_started'
          ? { finishedAt: null }
          : {}),
      ...(to !== 'running' ? { activity: null } : {}),
      // A step belongs to one attempt: clear it when the task ends or is retried.
      ...(FINISHED.has(to) || to === 'not_started' ? { step: null } : {}),
      // A merged task didn't fail: an earlier failure's cause (an AI provider's 503 the task
      // waited out) no longer applies.
      ...(to === 'merged' ? { failureCause: null, retryVerdict: null } : {}),
      updatedAt: now,
    })
    .where(eq(tasks.id, task.id));
  await appendRunEvent(ctx.tx, {
    runId: ctx.run.id,
    taskId: task.id,
    type: 'task.state',
    data: { from, to },
  });
  // One row per attempt, for the run metrics (never fails this event).
  await recordTaskAttempt(ctx, task, attempt, to);
};

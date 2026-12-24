import { tasks } from '@graph-execution-cloud/db';
import { redact } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import { notifyRunChanged } from '../../modules/events/service.js';
import type { EventHandler } from './index.js';
import { findTask, runSecretValues } from './task-row.js';
import { recordAttemptFailure } from './metrics.js';

export const MAX_FAILURE_CAUSE_CHARS = 500;

/**
 * Why a task failed and whether a retry may help (run-retry PRD §7.3): `tasks.failure_cause`
 * (redacted, cut to 500 characters) and `tasks.retry_verdict`; the latest one counts. An unknown
 * task is logged and skipped.
 */
export const taskFailure: EventHandler<'task_failure'> = async (
  ctx,
  event,
) => {
  const task = await findTask(ctx, event.engineTaskId, event.type);
  if (!task) return;
  const cause = [...redact(event.cause, await runSecretValues(ctx))]
    .slice(0, MAX_FAILURE_CAUSE_CHARS)
    .join('');
  await ctx.tx
    .update(tasks)
    .set({
      failureCause: cause,
      retryVerdict: event.verdict,
      updatedAt: ctx.deps.clock.now(),
    })
    .where(eq(tasks.id, task.id));
  // The cause of this attempt, kept per attempt for the run metrics.
  await recordAttemptFailure(ctx, task, cause, event.verdict);
  await notifyRunChanged(ctx.tx, ctx.run.id);
};

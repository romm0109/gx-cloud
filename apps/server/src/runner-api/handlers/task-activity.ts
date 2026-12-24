import { tasks } from '@graph-execution-cloud/db';
import { redact } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import { appendProgress } from '../../modules/runs/service.js';
import { notifyRunChanged } from '../../modules/events/service.js';
import type { EventHandler } from './index.js';
import { findTask, runSecretValues } from './task-row.js';

export const MAX_ACTIVITY_CHARS = 300;

/** The task's current activity line ("running `npm test`"), redacted and cut to 300 characters. */
export const taskActivity: EventHandler<'task_activity'> = async (
  ctx,
  event,
) => {
  const task = await findTask(ctx, event.engineTaskId, event.type);
  if (!task) return;
  const activity =
    event.activity === null
      ? null
      : [...redact(event.activity, await runSecretValues(ctx))]
          .slice(0, MAX_ACTIVITY_CHARS)
          .join('');
  const step = event.step ?? null;
  const stepChanged = step !== null && step !== task.step;
  await ctx.tx
    .update(tasks)
    .set({
      activity,
      ...(stepChanged ? { step } : {}),
      updatedAt: ctx.deps.clock.now(),
    })
    .where(eq(tasks.id, task.id));
  // One Activity feed line per step change; a repeated step adds none.
  if (stepChanged) await appendProgress(ctx.tx, ctx.run.id, `${task.title}: ${step}`);
  await notifyRunChanged(ctx.tx, ctx.run.id);
};

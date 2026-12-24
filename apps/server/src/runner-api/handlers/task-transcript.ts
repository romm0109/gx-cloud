import { tasks } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { EventHandler } from './index.js';
import { findTask } from './task-row.js';

/** The task's transcript was uploaded. A key outside `runs/<runId>/transcripts/` is refused. */
export const taskTranscript: EventHandler<'task_transcript'> = async (
  ctx,
  event,
) => {
  const prefix = `runs/${ctx.run.id}/transcripts/`;
  if (!event.key.startsWith(prefix) || event.key.includes('..')) {
    ctx.deps.logger.warn(
      { runId: ctx.run.id, engineTaskId: event.engineTaskId },
      "transcript key outside the run's prefix, refused",
    );
    return;
  }
  const task = await findTask(ctx, event.engineTaskId, event.type);
  if (!task) return;
  await ctx.tx
    .update(tasks)
    .set({ transcriptRef: event.key, updatedAt: ctx.deps.clock.now() })
    .where(eq(tasks.id, task.id));
};

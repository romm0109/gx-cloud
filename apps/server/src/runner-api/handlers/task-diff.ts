import { tasks } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { notifyRunChanged } from '../../modules/events/service.js';
import type { EventHandler } from './index.js';
import { findTask } from './task-row.js';

export const MAX_DIFF_FILES = 500;

/** The task's change stats: lines added and deleted, and at most 500 files. */
export const taskDiff: EventHandler<'task_diff'> = async (ctx, event) => {
  const task = await findTask(ctx, event.engineTaskId, event.type);
  if (!task) return;
  await ctx.tx
    .update(tasks)
    .set({
      linesAdded: event.linesAdded,
      linesDeleted: event.linesDeleted,
      diffFiles: event.files
        .slice(0, MAX_DIFF_FILES)
        .map((f) => ({ path: f.path, added: f.added, deleted: f.deleted })),
      updatedAt: ctx.deps.clock.now(),
    })
    .where(eq(tasks.id, task.id));
  await notifyRunChanged(ctx.tx, ctx.run.id);
};

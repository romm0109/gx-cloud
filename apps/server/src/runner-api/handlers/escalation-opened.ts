import { escalations, tasks } from '@graph-execution-cloud/db';
import { redact, toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import { appendRunEvent } from '../../modules/events/service.js';
import { taskTransitionAllowed } from '../../modules/runs/tasks.js';
import type { EventHandler } from './index.js';
import { findTask, runSecretValues } from './task-row.js';

/** An engine node of the review phase (`@fixer`, …), not a task. */
export const isReviewNode = (engineTaskId: string) =>
  engineTaskId.startsWith('@');

/**
 * An agent stopped on a task: saves the escalation (`reviewing`, the arbiter has it) and marks
 * the task `escalated`. A review step that stopped (the engine's fixer, `@fixer`) has no task:
 * its escalation is saved with its `node` instead, so its question reaches the user and expires
 * like any other (KAN-121). A repeated escalation id is ignored.
 */
export const escalationOpened: EventHandler<'escalation_opened'> = async (
  ctx,
  event,
) => {
  const node = isReviewNode(event.engineTaskId) ? event.engineTaskId : null;
  const task = node ? null : await findTask(ctx, event.engineTaskId, event.type);
  if (!node && !task) return;
  const secrets = await runSecretValues(ctx);
  const r = (s: string) => redact(s, secrets);
  const evidence = event.evidence.map((e) =>
    e.type === 'spec'
      ? { ...e, quote: r(e.quote) }
      : e.type === 'note'
        ? { ...e, text: r(e.text) }
        : {
            ...e,
            path: r(e.path),
            snippet: e.snippet.map((l) => ({ ...l, code: r(l.code) })),
          },
  );
  const now = ctx.deps.clock.now();
  const [row] = await ctx.tx
    .insert(escalations)
    .values({
      id: event.escalationId,
      runId: ctx.run.id,
      taskId: task?.id ?? null,
      node,
      category: event.category,
      reason: r(event.reason),
      evidence,
      status: 'reviewing',
      createdAt: now,
    })
    .onConflictDoNothing({ target: escalations.id })
    .returning({ id: escalations.id });
  if (!row) {
    ctx.deps.logger.warn(
      { runId: ctx.run.id, type: event.type, id: event.escalationId },
      'escalation exists already, skipped',
    );
    return;
  }

  if (task && task.state !== 'escalated') {
    if (taskTransitionAllowed(task.state, 'escalated', false)) {
      await ctx.tx
        .update(tasks)
        .set({ state: 'escalated', activity: null, updatedAt: now })
        .where(eq(tasks.id, task.id));
      await appendRunEvent(ctx.tx, {
        runId: ctx.run.id,
        taskId: task.id,
        type: 'task.state',
        data: { from: task.state, to: 'escalated', state: 'escalated' },
      });
    } else {
      ctx.deps.logger.warn(
        {
          runId: ctx.run.id,
          type: event.type,
          id: event.escalationId,
          from: task.state,
        },
        "escalated task can't become escalated, state kept",
      );
    }
  }
  await appendRunEvent(ctx.tx, {
    runId: ctx.run.id,
    taskId: task?.id ?? null,
    type: 'escalation.opened',
    data: {
      escalationId: toApiId('esc', row.id),
      category: event.category,
      ...(task ? { taskSeq: task.seq } : { node }),
    },
  });
};

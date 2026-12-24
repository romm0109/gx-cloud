import { escalations } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, inArray } from 'drizzle-orm';
import { appendRunEvent } from '../../modules/events/service.js';
import type { EventHandler } from './index.js';

/**
 * The user's answer was applied to the engine: the escalation is `resolved`, or `dropped`
 * when its tasks were dropped. An escalation already closed, or unknown, is logged and skipped.
 */
export const escalationResolved: EventHandler<'escalation_resolved'> = async (
  ctx,
  event,
) => {
  const [row] = await ctx.tx
    .update(escalations)
    .set({
      status: event.outcome === 'dropped' ? 'dropped' : 'resolved',
      resolvedAt: ctx.deps.clock.now(),
    })
    .where(
      and(
        eq(escalations.id, event.escalationId),
        eq(escalations.runId, ctx.run.id),
        inArray(escalations.status, ['reviewing', 'asked_user']),
      ),
    )
    .returning({ id: escalations.id, taskId: escalations.taskId });
  if (!row) {
    ctx.deps.logger.warn(
      { runId: ctx.run.id, type: event.type, id: event.escalationId },
      'escalation_resolved for an escalation that is unknown or closed, skipped',
    );
    return;
  }
  await appendRunEvent(ctx.tx, {
    runId: ctx.run.id,
    taskId: row.taskId,
    type: 'escalation.resolved',
    data: { escalationId: toApiId('esc', row.id), outcome: event.outcome },
  });
};

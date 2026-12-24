import { sandboxes } from '@graph-execution-cloud/db';
import { and, eq, isNull } from 'drizzle-orm';
import { notifyRunChanged } from '../../modules/events/service.js';
import { syncRunAiWait } from '../../modules/runs/ai-wait.js';
import { appendProgress } from '../../modules/runs/service.js';
import type { EventHandler } from './index.js';

/**
 * The sandbox's AI provider doesn't answer (R4.4): its `waiting_for_ai_since` is set (the first
 * one stays) and the run's becomes the earliest of its live sandboxes'; compute stops.
 */
export const aiWaiting: EventHandler<'ai_waiting'> = async (ctx, event) => {
  const { tx, deps } = ctx;
  const now = deps.clock.now();
  await tx
    .update(sandboxes)
    .set({ waitingForAiSince: now, updatedAt: now })
    .where(and(eq(sandboxes.id, ctx.sandbox.id), isNull(sandboxes.waitingForAiSince)));
  await syncRunAiWait(tx, ctx.run.id, now);
  const what = [
    event.status !== undefined ? `it answered ${event.status}` : null,
    event.step ? `during ${event.step}` : null,
  ].filter(Boolean);
  await appendProgress(
    tx,
    ctx.run.id,
    `Waiting for the AI provider${what.length ? ` (${what.join(', ')})` : ''}.`,
  );
  await notifyRunChanged(tx, ctx.run.id);
  deps.logger.info(
    { runId: ctx.run.id, sandboxId: ctx.sandbox.id, status: event.status, step: event.step },
    'sandbox waits for the AI provider',
  );
};

/**
 * The AI provider answers the sandbox again: its `waiting_for_ai_since` is cleared and the run's
 * recomputed. The sandbox's own step deadline moves forward by the wait.
 */
export const aiResumed: EventHandler<'ai_resumed'> = async (ctx) => {
  const { tx, deps } = ctx;
  const now = deps.clock.now();
  const [row] = await tx
    .select({
      since: sandboxes.waitingForAiSince,
      stepDeadlineAt: sandboxes.stepDeadlineAt,
    })
    .from(sandboxes)
    .where(eq(sandboxes.id, ctx.sandbox.id))
    .for('update');
  if (!row?.since) return;
  const waitedMs = Math.max(0, now.getTime() - row.since.getTime());
  await tx
    .update(sandboxes)
    .set({
      waitingForAiSince: null,
      ...(row.stepDeadlineAt
        ? { stepDeadlineAt: new Date(row.stepDeadlineAt.getTime() + waitedMs) }
        : {}),
      updatedAt: now,
    })
    .where(eq(sandboxes.id, ctx.sandbox.id));
  await syncRunAiWait(tx, ctx.run.id, now);
  await appendProgress(tx, ctx.run.id, 'The AI provider answers again.');
  await notifyRunChanged(tx, ctx.run.id);
  deps.logger.info(
    { runId: ctx.run.id, sandboxId: ctx.sandbox.id, waitedMs },
    'the AI provider answers the sandbox again',
  );
};

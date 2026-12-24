import { recordAiReset } from '../../egress/ai-reset.js';
import { notifyRunChanged } from '../../modules/events/service.js';
import type { EventHandler } from './index.js';

/**
 * The AI provider answered 429, 529 or 503 through the login relay (R6): stores when it said its
 * limit resets on the run (`runs.ai_resets_at`, never earlier than now; the latest wins). Without
 * `resetsAt` nothing is stored.
 */
export const aiLimit: EventHandler<'ai_limit'> = async (ctx, event) => {
  if (!event.resetsAt) return;
  await recordAiReset(
    ctx.tx,
    ctx.run.id,
    new Date(event.resetsAt),
    ctx.deps.clock.now(),
  );
  await notifyRunChanged(ctx.tx, ctx.run.id);
};

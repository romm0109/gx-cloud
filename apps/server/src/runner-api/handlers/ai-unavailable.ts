import { stopRunForAi } from '../../modules/runs/cancel.js';
import type { EventHandler } from './index.js';

/**
 * The AI provider stayed unavailable too long (R4.4): the run stops through the cancel path and
 * ends `cancelled` / `ai_unavailable` once its merged work is published (drafts for unfinished
 * slices); its checkpoints are kept, so it can be resumed for 7 days. A second one (another
 * sandbox) or one on an ended run changes nothing.
 */
export const aiUnavailable: EventHandler<'ai_unavailable'> = async (ctx, event) => {
  const stopped = await stopRunForAi(ctx.tx, ctx.deps, ctx.run.id);
  ctx.deps.logger.info(
    { runId: ctx.run.id, sandboxId: ctx.sandbox.id, waitedMs: event.waitedMs, stopped },
    stopped
      ? 'the AI provider stayed unavailable: the run stops'
      : 'ai_unavailable on a run already stopping or ended, ignored',
  );
};

import { appendProgress } from '../../modules/runs/service.js';
import type { EventHandler } from './index.js';

/** A line for the run page's Activity feed (what the runner is doing now). */
export const progress: EventHandler<'progress'> = async (ctx, event) => {
  await appendProgress(ctx.tx, ctx.run.id, event.message);
};

import type { RunnerContext } from '../context.js';
import { log } from '../log.js';

/**
 * The fake scenario's `crashSandbox` (R20): the sandbox of the named job (and slice) exits once
 * per generation, up to `times` generations, after the first task it merges and once the
 * checkpoint holding that task was saved, so its replacement doesn't redo the task.
 */
export function crashDue(ctx: RunnerContext): boolean {
  const crash = ctx.scenario?.crashSandbox;
  if (!crash || ctx.config.job !== crash.job) return false;
  if (crash.sliceSeq !== undefined && ctx.config.slice?.seq !== crash.sliceSeq)
    return false;
  return ctx.config.generation <= crash.times;
}

/** Sends what is queued (the checkpoint's `checkpoint_saved`) and exits the process, as a crash would. */
export async function crashSandbox(ctx: RunnerContext): Promise<void> {
  log.warn('crashSandbox: the sandbox process exits now', {
    generation: ctx.config.generation,
  });
  await ctx.api.flush().catch(() => {});
  ctx.api.exit(137);
}

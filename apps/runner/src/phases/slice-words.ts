import type { RunnerContext } from '../context.js';

/**
 * Whether the run has one slice: a plain run, whose progress has no slice wording (R8). A slice
 * or demo sandbox is told the run's slice count (`sliceCount`); the main sandbox has the plan.
 */
export function plainRun(ctx: RunnerContext): boolean {
  const n =
    ctx.config.slice?.sliceCount ??
    ctx.config.demo?.sliceCount ??
    (ctx.config.job === 'main' ? ctx.state.slices?.length : undefined);
  return n === 1;
}

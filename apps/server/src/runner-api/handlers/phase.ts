import { moveRun } from '../../modules/runs/state.js';
import type { EventHandler } from './index.js';

/**
 * The runner moved to a new phase. A move `RUN_TRANSITIONS` refuses throws `InvalidTransition`
 * (the batch skips that event and writes an `ops_alert`). `moveRun` starts compute on `running`.
 */
export const phase: EventHandler<'phase'> = async (ctx, event) => {
  // The server moves the run to `setting_up` itself (hello, sign-in): the runner's report of it is a no-op.
  if (event.phase === ctx.run.status) return;
  await moveRun(ctx.tx, ctx.run.id, event.phase, {}, {
    logger: ctx.deps.logger,
    now: ctx.deps.clock.now(),
  });
  ctx.run = { ...ctx.run, status: event.phase };
};

import {
  FINISH_REASONS,
  type FinishReason,
  type RunnerCommand,
} from '@graph-execution-cloud/contracts';
import { saveCheckpoint } from '../checkpoint.js';
import type { RunnerContext } from '../context.js';
import { log } from '../log.js';

/**
 * The compute commands (PRD 7.11): `prepare_pause` before the sandbox is frozen, `hard_stop`
 * at the compute limit. The run phase applies a stop that
 * came before the engine started, and reports the tasks a hard stop left unfinished.
 */

/** Saves a checkpoint and makes sure the server has `checkpoint_saved` before the ack. */
export async function handlePreparePause(ctx: RunnerContext): Promise<void> {
  await saveCheckpoint(ctx, 'pause');
  await ctx.api.flush();
  // The process keeps long-polling: the platform freezes it, and it goes on after the resume.
  log.info('pause checkpoint saved, waiting to be paused');
}

/** Stops every task now. The run phase reports the unfinished ones `not_done`, then the wrap-up finishes. */
export async function handleHardStop(
  ctx: RunnerContext,
  cmd: Extract<RunnerCommand, { type: 'hard_stop' }>,
): Promise<void> {
  const reason = cmd.payload.reason as FinishReason;
  ctx.state.stopReason = (FINISH_REASONS as readonly string[]).includes(reason)
    ? reason
    : 'compute_limit';
  ctx.state.stopped = true;
  await ctx.engine?.hardStop();
  log.info('hard stop', { reason: ctx.state.stopReason });
}

/**
 * The user cancelled with finished work (PRD 7.12): every task stops now, the run phase reports
 * the unfinished ones `not_done`, and the wrap-up bundles only the merged work, without the
 * latest base or a review, then reports `finished` with `partial` and `user_cancelled`.
 */
export async function handleCancel(ctx: RunnerContext): Promise<void> {
  ctx.state.stopReason = 'user_cancelled';
  ctx.state.stopped = true;
  await ctx.engine?.hardStop();
  log.info('cancelled by the user');
}

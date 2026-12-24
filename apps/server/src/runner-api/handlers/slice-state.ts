import { sliceRepos, slices } from '@graph-execution-cloud/db';
import { redact } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import { appendRunEvent } from '../../modules/events/service.js';
import { syncSliceCounting } from '../../modules/runs/compute.js';
import { demoOrPublish } from '../../modules/sandboxes/demo-jobs.js';
import type { EventHandler } from './index.js';
import { runSecretValues } from './task-row.js';

/**
 * A slice of a sliced run changed state (stacked-slices PRD §7.4, §7.5): `slices.state` and
 * `updated_at` follow it, and its `reason` (why it failed or was skipped) goes on each of the
 * slice's `slice_repos.not_done_reason` (cleared when it runs or passes). A `failed`/`skipped`
 * slice's reason is also `slices.failure_reason` (run-retry PRD §7.3), cleared when it's pending,
 * running or passed again. A `slice.state` run event
 * tells the live run page. A slice that passed with something to publish gets its demo sandbox
 * (R13, `demoOrPublish`): its PRs open once the demo is in. An unknown slice is logged and
 * skipped; the same state again is a no-op.
 */
export const sliceState: EventHandler<'slice_state'> = async (ctx, event) => {
  const [slice] = await ctx.tx
    .select()
    .from(slices)
    .where(and(eq(slices.runId, ctx.run.id), eq(slices.seq, event.sliceSeq)))
    .limit(1);
  if (!slice) {
    ctx.deps.logger.warn(
      { runId: ctx.run.id, sliceSeq: event.sliceSeq },
      "slice_state for a slice the run doesn't have, skipped",
    );
    return;
  }
  const reason =
    event.reason === undefined
      ? null
      : redact(event.reason, await runSecretValues(ctx));
  if (slice.state === event.state && reason === null) return;
  const now = ctx.deps.clock.now();
  const failed = event.state === 'failed' || event.state === 'skipped';
  const clears = ['pending', 'running', 'passed'].includes(event.state);
  await ctx.tx
    .update(slices)
    .set({
      state: event.state,
      updatedAt: now,
      ...(failed && reason !== null ? { failureReason: reason } : {}),
      ...(clears ? { failureReason: null } : {}),
    })
    .where(eq(slices.id, slice.id));
  if (reason !== null || event.state === 'running' || event.state === 'passed')
    await ctx.tx
      .update(sliceRepos)
      .set({ notDoneReason: reason })
      .where(eq(sliceRepos.sliceId, slice.id));
  await appendRunEvent(ctx.tx, {
    runId: ctx.run.id,
    type: 'slice.state',
    data: {
      sliceSeq: event.sliceSeq,
      from: slice.state,
      to: event.state,
      ...(reason !== null ? { reason } : {}),
    },
  });
  if (event.state === 'passed')
    await demoOrPublish(ctx.tx, ctx.deps, ctx.run.id, event.sliceSeq);
  // A sliced run counts compute while a slice builds (R9), in its sandbox or the main one.
  await syncSliceCounting(ctx.tx, ctx.run.id, ctx.deps.clock.now());
};

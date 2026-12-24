import { runs, slices } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { appendRunEvent } from '../../modules/events/service.js';
import type { EventHandler } from './index.js';

/** The one checkpoint key of a run (implementation guide 9.3), the key `POST /uploads` hands out. */
export const checkpointKey = (runId: string) =>
  `runs/${runId}/checkpoint.tar.gz`;

/** The checkpoint key of a slice sandbox (R5): a replacement restores from it. */
export const sliceCheckpointKey = (runId: string, sliceId: string) =>
  `runs/${runId}/slices/${sliceId}/checkpoint.tar.gz`;

/**
 * The runner uploaded a checkpoint: `runs.checkpoint_ref` points at it, and
 * `checkpoint_merged_task_ids` holds the tasks merged in it (what a recovery trusts).
 * One saved before a pause (`reason: 'pause'`) queues `pause_sandbox`, which re-checks the run before pausing
 * (a main sandbox on a provider that can't pause is kept running; a slice sandbox there is cold-paused).
 */
export const checkpointSaved: EventHandler<'checkpoint_saved'> = async (
  ctx,
  event,
) => {
  const { tx, deps } = ctx;
  const runId = ctx.run.id;
  // A slice sandbox's checkpoint belongs to its slice, not to the run.
  if (ctx.sandbox.job === 'slice' && ctx.sandbox.sliceId) {
    const sliceKey = sliceCheckpointKey(runId, ctx.sandbox.sliceId);
    if (event.key !== sliceKey) {
      deps.logger.warn(
        { runId, key: event.key },
        'checkpoint_saved with a key this slice was never given, ignored',
      );
      return;
    }
    await tx
      .update(slices)
      .set({
        checkpointRef: sliceKey,
        checkpointMergedTaskIds: event.mergedEngineTaskIds ?? null,
        updatedAt: deps.clock.now(),
      })
      .where(eq(slices.id, ctx.sandbox.sliceId));
    deps.logger.info(
      {
        runId,
        sandboxId: ctx.sandbox.id,
        sliceId: ctx.sandbox.sliceId,
        generation: ctx.sandbox.generation,
        job: 'slice',
        reason: event.reason,
        bytes: event.sizeBytes ?? null,
      },
      'slice checkpoint saved',
    );
    // A provider that can't pause (R4): the pause checkpoint `pause_sandbox` asked for is saved,
    // so the slice sandbox is cold-paused now (the job re-checks that the relay is still down).
    if (event.reason === 'pause' && deps.sandboxes.capabilities.pause === 'none') {
      await deps.jobs.add(
        tx,
        'pause_sandbox',
        { runId, sandboxId: ctx.sandbox.id, checkpointSaved: true },
        { jobKey: `pause_sandbox:${ctx.sandbox.id}:cold` },
      );
    }
    return;
  }
  const key = checkpointKey(runId);
  if (event.key !== key) {
    deps.logger.warn(
      { runId, key: event.key },
      'checkpoint_saved with a key this run was never given, ignored',
    );
    return;
  }
  await tx
    .update(runs)
    .set({
      checkpointRef: key,
      checkpointMergedTaskIds: event.mergedEngineTaskIds ?? null,
      checkpointPhase: event.phase ?? null,
      updatedAt: deps.clock.now(),
    })
    .where(eq(runs.id, runId));
  ctx.run = {
    ...ctx.run,
    checkpointRef: key,
    checkpointMergedTaskIds: event.mergedEngineTaskIds ?? null,
  };
  // The size a restore will download (run-retry PRD §7.11); the run page shows nothing new.
  deps.logger.info(
    {
      runId,
      sandboxId: ctx.sandbox.id,
      generation: ctx.sandbox.generation,
      job: ctx.sandbox.job,
      reason: event.reason,
      bytes: event.sizeBytes ?? null,
    },
    'checkpoint saved',
  );
  await appendRunEvent(tx, {
    runId,
    type: 'checkpoint.saved',
    data: {
      reason: event.reason,
      ...(event.phase ? { phase: event.phase } : {}),
      ...(event.savedAt ? { savedAt: event.savedAt } : {}),
    },
  });
  if (event.reason === 'pause') {
    await deps.jobs.add(
      tx,
      'pause_sandbox',
      { runId },
      { jobKey: `pause_sandbox:${runId}` },
    );
  }
};

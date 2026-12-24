import { runMerges } from '@graph-execution-cloud/db';
import { redact } from '@graph-execution-cloud/shared';
import type { EventHandler } from './index.js';
import { metricLinks } from './metrics.js';
import { runSecretValues } from './task-row.js';

/**
 * One merge of the run and how it went (run metrics, `docs/prd/eval-metrics.md`): a `run_merges`
 * row; the same key again (a resumed engine run merging the task again) replaces it. `detail` is
 * redacted. Unknown task, slice or repo links are left null.
 */
export const mergeRecorded: EventHandler<'merge_recorded'> = async (
  ctx,
  event,
) => {
  const links = await metricLinks(ctx, event);
  const now = ctx.deps.clock.now();
  const detail =
    event.detail === null
      ? null
      : redact(event.detail, await runSecretValues(ctx));
  const values = {
    sandboxId: ctx.sandbox.id,
    ...links,
    kind: event.kind,
    sourceRef: event.sourceRef,
    targetRef: event.targetRef,
    conflicted: event.conflicted,
    conflictedFiles: event.conflictedFiles,
    outcome: event.outcome,
    resolverAttempts: event.resolverAttempts,
    detail,
    startedAt: event.startedAt ? new Date(event.startedAt) : null,
    finishedAt: event.finishedAt ? new Date(event.finishedAt) : now,
    updatedAt: now,
  };
  await ctx.tx
    .insert(runMerges)
    .values({ runId: ctx.run.id, mergeKey: event.key, ...values })
    .onConflictDoUpdate({
      target: [runMerges.runId, runMerges.mergeKey],
      set: values,
    });
};

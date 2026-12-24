import { runRepos, sliceRepos, slices } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import { notifyRunChanged } from '../../modules/events/service.js';
import type { EventHandler } from './index.js';
import { findRunRepo } from './run-repo.js';

/**
 * The reviewers' results of a repo's engine run (`ReviewerResult[]`, stored as the bare array):
 * they replace the stored ones. With `sliceSeq` they go on that slice's `slice_repos` row.
 */
export const reviewResults: EventHandler<'review_results'> = async (
  ctx,
  event,
) => {
  const runRepo = await findRunRepo(ctx, event.runRepoId, event.type);
  if (!runRepo) return;
  if (event.sliceSeq !== undefined) {
    const [row] = await ctx.tx
      .select({ id: sliceRepos.id })
      .from(sliceRepos)
      .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
      .where(
        and(
          eq(slices.runId, ctx.run.id),
          eq(slices.seq, event.sliceSeq),
          eq(sliceRepos.runRepoId, runRepo.id),
        ),
      )
      .limit(1);
    if (!row) {
      ctx.deps.logger.warn(
        { runId: ctx.run.id, runRepoId: runRepo.id, sliceSeq: event.sliceSeq },
        "review_results for a slice repo the run doesn't have, skipped",
      );
      return;
    }
    await ctx.tx
      .update(sliceRepos)
      .set({ reviewResults: event.reviewers })
      .where(eq(sliceRepos.id, row.id));
  } else {
    await ctx.tx
      .update(runRepos)
      .set({ reviewResults: event.reviewers })
      .where(eq(runRepos.id, runRepo.id));
  }
  await notifyRunChanged(ctx.tx, ctx.run.id);
};

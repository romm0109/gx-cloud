import { runRepos, sliceRepos, slices } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import { notifyRunChanged } from '../../modules/events/service.js';
import type { EventHandler } from './index.js';
import { findRunRepo } from './run-repo.js';

/**
 * The latest graph of a repo's engine run: it replaces the stored one (no history). With
 * `sliceSeq` (a sliced run) it's the graph of that slice's engine run in the repo, stored on the
 * `slice_repos` row. The size limit (`MAX_ENGINE_GRAPH_BYTES`) is checked for the whole batch
 * before any event is applied.
 */
export const engineGraph: EventHandler<'engine_graph'> = async (ctx, event) => {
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
        "engine_graph for a slice repo the run doesn't have, skipped",
      );
      return;
    }
    await ctx.tx
      .update(sliceRepos)
      .set({ engineGraph: event.graph })
      .where(eq(sliceRepos.id, row.id));
  } else {
    await ctx.tx
      .update(runRepos)
      .set({ engineGraph: event.graph })
      .where(eq(runRepos.id, runRepo.id));
  }
  await notifyRunChanged(ctx.tx, ctx.run.id);
};

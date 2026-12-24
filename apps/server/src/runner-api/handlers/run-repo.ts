import { runRepos } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { EventContext } from './index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The event's run repo, or null (logged) when it isn't one of this run's repos. */
export async function findRunRepo(
  ctx: EventContext,
  runRepoId: string,
  type: string,
) {
  const [row] = UUID.test(runRepoId)
    ? await ctx.tx
        .select()
        .from(runRepos)
        .where(and(eq(runRepos.id, runRepoId), eq(runRepos.runId, ctx.run.id)))
        .limit(1)
    : [];
  if (!row)
    ctx.deps.logger.warn(
      { runId: ctx.run.id, runRepoId, type },
      "runner event for a repo that isn't the run's, skipped",
    );
  return row ?? null;
}

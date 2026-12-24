import { runRepos, tasks } from '@graph-execution-cloud/db';
import { and, eq, isNotNull } from 'drizzle-orm';
import { getRepoSecrets } from '../../modules/repos/service.js';
import type { EventContext } from './index.js';

/** The event's task by `(run_id, engine_task_id)`, or null (logged) when the run has no such task. */
export async function findTask(
  ctx: EventContext,
  engineTaskId: string,
  type: string,
) {
  const [row] = await ctx.tx
    .select()
    .from(tasks)
    .where(
      and(eq(tasks.runId, ctx.run.id), eq(tasks.engineTaskId, engineTaskId)),
    )
    .limit(1);
  if (!row)
    ctx.deps.logger.warn(
      { runId: ctx.run.id, engineTaskId, type },
      "runner event for a task the run doesn't have, skipped",
    );
  return row ?? null;
}

const secretCache = new WeakMap<EventContext, Promise<string[]>>();

/** The decrypted test secret values of the run's repos, loaded once per event batch. */
export function runSecretValues(ctx: EventContext): Promise<string[]> {
  let cached = secretCache.get(ctx);
  if (!cached) {
    cached = (async () => {
      const rows = await ctx.tx
        .select({ repoId: runRepos.repoId })
        .from(runRepos)
        .where(and(eq(runRepos.runId, ctx.run.id), isNotNull(runRepos.repoId)));
      const all = await Promise.all(
        rows.map((r) => getRepoSecrets(ctx.tx, r.repoId!, ctx.deps.crypto)),
      );
      return [...new Set(all.flatMap((s) => Object.values(s)))];
    })();
    secretCache.set(ctx, cached);
  }
  return cached;
}

import { runs, withTx } from '@graph-execution-cloud/db';
import { and, eq, isNotNull, isNull, or } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { JobHandler } from '../../worker/jobs.js';
import { hasRepoAccess } from '../github/service.js';
import { resumePublishingForRun } from './github-hold.js';

/**
 * Lost access to a repo (R4.5): a 404 for the repo or a 403 for push access holds the run as
 * `repo_access_lost` (`runs.github_hold_repo`). **Try again** (`POST /runs/:id/retry-github`) and
 * the hourly `check_repo_access` check the access with the user's token and publish again once
 * it's back.
 */

type RunRow = typeof runs.$inferSelect;

/** Whether the run's publishing is held because we lost access to one of its repos. */
export const heldForRepoAccess = (
  run: Pick<RunRow, 'status' | 'githubBlockedAt' | 'githubHoldReason' | 'purgedAt'>,
): boolean =>
  run.githubHoldReason === 'repo_access_lost' &&
  run.purgedAt === null &&
  (run.status === 'waiting_for_github' || run.githubBlockedAt !== null);

/**
 * Checks the access of a run held as `repo_access_lost` and, when it's back, publishes again
 * (`resumePublishingForRun`, which clears the hold reason). `not_held`: nothing to do; `lost`:
 * still no access, nothing changed. Errors checking the access (GitHub disconnected, rejecting
 * the token, not answering) are thrown.
 */
export async function retryRepoAccess(
  deps: Deps,
  runId: string,
): Promise<'not_held' | 'lost' | 'resumed'> {
  const [run] = await deps.db.select().from(runs).where(eq(runs.id, runId)).limit(1);
  if (!run || !heldForRepoAccess(run)) return 'not_held';
  if (!(await hasRepoAccess(deps, run.userId, run.githubHoldRepo ?? ''))) return 'lost';
  await withTx(deps.db, (tx) => resumePublishingForRun(tx, deps, runId));
  deps.logger.info({ runId, repo: run.githubHoldRepo }, 'repo access is back');
  return 'resumed';
}

/**
 * `check_repo_access` (hourly): every run held as `repo_access_lost` publishes again once access
 * to its repo is back (`retryRepoAccess`). One failure doesn't stop the others.
 */
export const checkRepoAccessJob: JobHandler<Record<string, never>> = async (_payload, deps) => {
  const rows = await deps.db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.githubHoldReason, 'repo_access_lost'),
        isNull(runs.purgedAt),
        or(eq(runs.status, 'waiting_for_github'), isNotNull(runs.githubBlockedAt)),
      ),
    );
  let resumed = 0;
  for (const { id } of rows) {
    try {
      if ((await retryRepoAccess(deps, id)) === 'resumed') resumed++;
    } catch (err) {
      deps.logger.warn(
        { runId: id, error: err instanceof Error ? err.message : String(err) },
        'check_repo_access: checking the access failed',
      );
    }
  }
  deps.logger.info({ runs: rows.length, resumed }, 'check_repo_access');
};

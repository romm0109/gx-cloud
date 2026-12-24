import type { RunDetail } from '@graph-execution-cloud/contracts';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { repoAccessLostText } from '../prs/github-hold.js';
import { retryRepoAccess } from '../prs/repo-access.js';
import { getOwnedRun, getRunDetail } from './service.js';

/**
 * **Try again** on a run held because we lost access to a repo (`POST /runs/:runId/retry-github`,
 * R4.5): checks the access with the user's token and, when it's back, publishes again
 * (`retryRepoAccess`) and returns the run. Still no access: `409 repo_access_lost`. A run that
 * isn't held that way: nothing to do, the run as it is.
 */
export async function retryGitHub(
  deps: Deps,
  userId: string,
  apiId: string,
): Promise<RunDetail> {
  const run = await getOwnedRun(deps.db, userId, apiId);
  if ((await retryRepoAccess(deps, run.id)) === 'lost')
    throw new AppError(
      409,
      'repo_access_lost',
      repoAccessLostText(run.githubHoldRepo ?? 'the repo'),
    );
  return getRunDetail(deps, userId, apiId);
}

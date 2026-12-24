import type { JobHandler } from '../../worker/jobs.js';
import { checkGitHubAccess } from '../github/revocation.js';
import { cleanOrphanSandboxes } from './orphans.js';
import { purgeOldData } from './purge.js';

/** The recurring upkeep jobs (crontab, UTC). */

/** Daily: checks every active GitHub token and refreshes each selected repo's `status`. */
export const checkGitHubAccessJob: JobHandler<unknown> = async (
  _payload,
  deps,
) => {
  await checkGitHubAccess(deps);
};

/** Hourly: destroys sandboxes on the platform that no active run owns. */
export const cleanOrphanSandboxesJob: JobHandler<unknown> = async (
  _payload,
  deps,
) => {
  await cleanOrphanSandboxes(deps);
};

/** Daily: the 30-day purge (PRD 7.17). */
export const purgeOldDataJob: JobHandler<unknown> = async (_payload, deps) => {
  await purgeOldData(deps);
};

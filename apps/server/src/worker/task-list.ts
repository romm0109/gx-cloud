import type { TaskList } from 'graphile-worker';
import type { Deps } from '../deps.js';
import { sendEmailJob } from '../emails/jobs.js';
import { checkDeadlinesJob, watchdogJob } from '../modules/deadlines/jobs.js';
import { revokeGitHub } from '../modules/github/jobs.js';
import {
  checkGitHubAccessJob,
  cleanOrphanSandboxesJob,
  purgeOldDataJob,
} from '../modules/maintenance/jobs.js';
import { deleteCheckpointJob } from '../modules/maintenance/checkpoints.js';
import { reportUsageMetricsJob } from '../modules/maintenance/usage-metrics.js';
import { oidcPayloadsCleanupJob } from '../modules/oauth/jobs.js';
import { deliverNotification } from '../modules/notifications/jobs.js';
import { signInCodesCleanupJob } from '../modules/sign-in/jobs.js';
import { resumePublishingJob } from '../modules/prs/github-hold.js';
import { checkRepoAccessJob } from '../modules/prs/repo-access.js';
import { publishSliceJob } from '../modules/prs/slice-publish.js';
import {
  createSandbox,
  destroySandbox,
} from '../modules/sandboxes/jobs.js';
import { grantSandboxesJob } from '../modules/sandboxes/admission.js';
import {
  pauseSandbox,
  resumeSandbox,
} from '../modules/sandboxes/pause-jobs.js';
import type { JobHandler, JobName } from './jobs.js';

/**
 * Every job handler, by name. Later tasks add one line per job, e.g.
 * `send_email: sendEmailJob,` (imported from `modules/<area>/jobs.ts`).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const handlers: Partial<Record<JobName, JobHandler<any>>> = {
  send_email: sendEmailJob,
  deliver_notification: deliverNotification,
  revoke_github: revokeGitHub,
  create_sandbox: createSandbox,
  destroy_sandbox: destroySandbox,
  grant_sandboxes: grantSandboxesJob,
  delete_checkpoint: deleteCheckpointJob,
  pause_sandbox: pauseSandbox,
  resume_sandbox: resumeSandbox,
  check_deadlines: checkDeadlinesJob,
  publish_slice: publishSliceJob,
  resume_publishing: resumePublishingJob,
  watchdog: watchdogJob,
  clean_orphan_sandboxes: cleanOrphanSandboxesJob,
  check_github_access: checkGitHubAccessJob,
  check_repo_access: checkRepoAccessJob,
  purge_old_data: purgeOldDataJob,
  oidc_payloads_cleanup: oidcPayloadsCleanupJob,
  sign_in_codes_cleanup: signInCodesCleanupJob,
  report_usage_metrics: reportUsageMetricsJob,
};

export function buildTaskList(
  deps: Deps,
  list: Partial<Record<JobName, JobHandler<any>>> = handlers,
): TaskList {
  const taskList: TaskList = {};
  for (const [name, handler] of Object.entries(list)) {
    if (!handler) continue;
    taskList[name] = async (payload, helpers) => {
      await handler(payload, deps, {
        attempts: helpers.job.attempts,
        maxAttempts: helpers.job.max_attempts,
      });
    };
  }
  return taskList;
}

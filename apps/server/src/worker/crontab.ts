/**
 * Graphile Worker crontab lines. Later tasks append lines such as
 * `'* * * * * watchdog'`.
 */
export const CRONTAB: string[] = [
  // The backstop for each worker's 15-second loop (`startDeadlineLoop`).
  '* * * * * check_deadlines',
  // The watchdog (R5): step deadlines, silent sandboxes, runs nobody works on.
  '* * * * * watchdog',
  // Destroys sandboxes no active run owns. All times UTC.
  '0 * * * * clean_orphan_sandboxes',
  // Checks every GitHub token and refreshes the repos' status (PRD 7.2).
  '17 3 * * * check_github_access',
  // Runs held as `repo_access_lost` publish again once access to the repo is back (R4.5).
  '41 * * * * check_repo_access',
  // The 30-day purge (PRD 7.17).
  '37 3 * * * purge_old_data',
  // Deletes expired OAuth codes, tokens, interactions and sessions (`oidc_payloads`).
  '23 * * * * oidc_payloads_cleanup',
  // Deletes the sign-in codes no runner took within 10 minutes (`sign_in_codes`, R4.1).
  '* * * * * sign_in_codes_cleanup',
  // Logs user, run and sandbox counts for the CloudWatch dashboard (deploy/aws/modules/monitoring).
  '*/5 * * * * report_usage_metrics',
];

import type { Db, Tx } from '@graph-execution-cloud/db';
import { sql } from 'drizzle-orm';
import type { Deps } from '../deps.js';

export const JOB_NAMES = [
  'send_email',
  'deliver_notification',
  'create_sandbox',
  'pause_sandbox',
  'resume_sandbox',
  'destroy_sandbox',
  'grant_sandboxes',
  'delete_checkpoint',
  'publish_slice',
  'resume_publishing',
  'revoke_github',
  'check_deadlines',
  'watchdog',
  'clean_orphan_sandboxes',
  'check_github_access',
  'check_repo_access',
  'purge_old_data',
  'oidc_payloads_cleanup',
  'sign_in_codes_cleanup',
  'report_usage_metrics',
] as const;
export type JobName = (typeof JOB_NAMES)[number];

export interface JobOptions {
  jobKey?: string;
  runAt?: Date;
  /**
   * Runs the job this long after the database's real `now()` (instead of `runAt`). For waits that
   * must pass in real time even when `deps.clock` was moved (the dev `OffsetClock`).
   */
  delayMs?: number;
  maxAttempts?: number;
  /**
   * graphile-worker's named queue: the jobs of one queue run one at a time, in order (a run's
   * publish jobs, `publish:<runId>`, run-retry PRD §7.8).
   */
  queueName?: string;
}

export interface Jobs {
  /** Queues a job inside `tx`, so it exists only if the transaction commits. */
  add(
    tx: Tx | Db,
    name: JobName,
    payload: object,
    opts?: JobOptions,
  ): Promise<void>;
}

/** The running job's attempt (from 1) and how many it gets. */
export interface JobRun {
  attempts: number;
  maxAttempts: number;
}

export type JobHandler<P> = (
  payload: P,
  deps: Deps,
  job?: JobRun,
) => Promise<void>;

export function createJobs(): Jobs {
  return {
    async add(tx, name, payload, opts = {}) {
      await tx.execute(sql`select graphile_worker.add_job(
        ${name}::text,
        ${JSON.stringify(payload)}::json,
        queue_name => ${opts.queueName ?? null}::text,
        run_at => ${
          opts.delayMs !== undefined
            ? sql`now() + make_interval(secs => ${opts.delayMs / 1000}::double precision)`
            : sql`${opts.runAt ? opts.runAt.toISOString() : null}::timestamptz`
        },
        max_attempts => ${opts.maxAttempts ?? 10}::int,
        job_key => ${opts.jobKey ?? null}::text
      )`);
    },
  };
}

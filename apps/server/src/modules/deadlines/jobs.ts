import type { JobHandler } from '../../worker/jobs.js';
import { checkDeadlines } from './service.js';
import { watchdog } from './watchdog.js';

/** `check_deadlines`: queued every minute by the crontab, as a backstop to each worker's 15-second loop. */
export const checkDeadlinesJob: JobHandler<unknown> = async (
  _payload,
  deps,
) => {
  await checkDeadlines(deps);
};

/** `watchdog` (R5): every minute, checks every run and every sandbox. */
export const watchdogJob: JobHandler<unknown> = async (_payload, deps) => {
  await watchdog(deps);
};

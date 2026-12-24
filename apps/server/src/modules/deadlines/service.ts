import type { Deps } from '../../deps.js';
import {
  checkers as defaultCheckers,
  type DeadlineChecker,
} from './checkers.js';

/** Per checker: how many ids were due, handled without error, and failed. */
export type CheckSummary = Record<
  string,
  { due: number; handled: number; failed: number }
>;

/**
 * "What's due now?": runs each checker's `due`, then `handle` for each id, each in its own
 * transaction. An error is logged per id so one bad row doesn't stop the others. Several
 * workers may run this at once: each `handle` locks and re-checks, so that's safe.
 */
export async function checkDeadlines(
  deps: Deps,
  checkers: DeadlineChecker[] = defaultCheckers,
): Promise<CheckSummary> {
  const summary: CheckSummary = {};
  for (const checker of checkers) {
    const s = (summary[checker.name] = { due: 0, handled: 0, failed: 0 });
    let ids: string[];
    try {
      ids = await checker.due(deps.db, deps.clock.now());
    } catch (err) {
      deps.logger.error(
        { err, checker: checker.name },
        'deadline checker: due failed',
      );
      s.failed++;
      continue;
    }
    s.due = ids.length;
    for (const id of ids) {
      try {
        await checker.handle(deps, id, deps.clock.now());
        s.handled++;
      } catch (err) {
        s.failed++;
        deps.logger.error(
          { err, checker: checker.name, id },
          'deadline checker: handle failed',
        );
      }
    }
  }
  return summary;
}

export const CHECK_DEADLINES_INTERVAL_MS = 15_000;

/**
 * Runs `checkDeadlines` every 15 seconds, skipping a tick while the previous one still runs.
 * `stop` clears the timer and waits for a tick in progress.
 */
export function startDeadlineLoop(
  deps: Deps,
  intervalMs = CHECK_DEADLINES_INTERVAL_MS,
): { stop(): Promise<void> } {
  let running: Promise<unknown> | null = null;
  const timer = setInterval(() => {
    if (running) return;
    running = checkDeadlines(deps)
      .catch((err) => deps.logger.error({ err }, 'check_deadlines loop failed'))
      .finally(() => {
        running = null;
      });
  }, intervalMs);
  timer.unref?.();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}

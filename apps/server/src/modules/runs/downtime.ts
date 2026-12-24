import {
  ACTIVE_RUN_STATUSES,
  runs,
  withTx,
} from '@graph-execution-cloud/db';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { appendRunEvent } from '../events/service.js';
import { closeStretch, lastReportOf } from './compute.js';

/**
 * Our own downtime isn't charged: a sandbox can't report to a server that is down. On boot, before
 * anything reads a balance or takes a report, every counting run none of whose sandboxes reported
 * for `DEAD_SANDBOX_AFTER_SECONDS` has its stretch closed at the last report, and counts again from
 * now. When another server process took the reports meanwhile (a rolling deploy) they are fresh and
 * nothing changes; run twice, the second finds the stretch just begun. A sandbox that didn't
 * survive the downtime is found by the watchdog, as ever.
 */
export async function skipDowntime(
  deps: Pick<Deps, 'db' | 'clock' | 'config' | 'logger'>,
): Promise<void> {
  const counting = and(
    inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
    isNotNull(runs.computeCountingSince),
  );
  const ids = await deps.db.select({ id: runs.id }).from(runs).where(counting);
  for (const { id } of ids) {
    try {
      await withTx(deps.db, async (tx) => {
        const [run] = await tx
          .select()
          .from(runs)
          .where(and(eq(runs.id, id), counting))
          .for('update');
        if (!run?.computeCountingSince) return;
        const now = deps.clock.now();
        const since = run.computeCountingSince;
        const report = await lastReportOf(tx, id);
        const until = report && report > since ? report : since;
        const downMs = now.getTime() - until.getTime();
        if (downMs <= deps.config.DEAD_SANDBOX_AFTER_SECONDS * 1000) return;
        const usedMs = await closeStretch(tx, run, until, now);
        await tx.update(runs).set({ computeCountingSince: now }).where(eq(runs.id, id));
        await appendRunEvent(tx, { runId: id, type: 'compute.paused', data: { usedMs } });
        await appendRunEvent(tx, { runId: id, type: 'compute.resumed', data: { usedMs } });
        deps.logger.info({ runId: id, downMs }, 'downtime not counted as working time');
      });
    } catch (err) {
      deps.logger.error({ err, runId: id }, 'could not skip the downtime of a run');
    }
  }
}

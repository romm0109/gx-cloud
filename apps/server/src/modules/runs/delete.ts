import {
  ACTIVE_RUN_STATUSES,
  runs,
  sandboxes,
  withTx,
} from '@graph-execution-cloud/db';
import { fromApiId } from '@graph-execution-cloud/shared';
import { and, eq, ne } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { runNotFound } from './service.js';

/**
 * Deleting a run from the dashboard (data model §5): the row and everything it owns go
 * (cascades). Its `usage_ledger` and `usage_days` rows stay with `run_id` null, so today's
 * limit doesn't go back and the hours it used stay used (a refunded run's rows stay
 * refunded). Its stored objects (`runs/<id>/`, the demo under `runs/<id>/demo/` too) are
 * deleted after commit; the demo GIF token goes with the row. PRs on GitHub are untouched.
 */

export const runActive = () =>
  new AppError(
    409,
    'run_active',
    'This run is still active. Cancel it first, then delete it.',
  );

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);

export async function deleteRun(
  deps: Deps,
  userId: string,
  apiId: string,
): Promise<void> {
  let runId: string;
  try {
    runId = fromApiId('run', apiId);
  } catch {
    throw runNotFound(apiId);
  }

  await withTx(deps.db, async (tx) => {
    const [run] = await tx
      .select({ userId: runs.userId, status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .for('update');
    if (!run || run.userId !== userId) throw runNotFound(apiId);
    if (ACTIVE.has(run.status)) throw runActive();

    // A sandbox whose destroy hasn't finished yet: the job must work without the row.
    const live = await tx
      .select({
        id: sandboxes.id,
        generation: sandboxes.generation,
        providerId: sandboxes.providerSandboxId,
      })
      .from(sandboxes)
      .where(
        and(eq(sandboxes.runId, runId), ne(sandboxes.status, 'destroyed')),
      );
    for (const s of live) {
      await deps.jobs.add(
        tx,
        'destroy_sandbox',
        {
          runId,
          generation: s.generation,
          sandboxId: s.id,
          providerId: s.providerId,
          reason: 'run_deleted',
        },
        { jobKey: `destroy_sandbox:${runId}:${s.id}` },
      );
    }
    await tx.delete(runs).where(eq(runs.id, runId));
  });

  try {
    await deps.store.deletePrefix(`runs/${runId}/`);
  } catch (err) {
    deps.logger.error(
      { err, runId },
      'delete run: deleting the stored objects failed',
    );
  }
  deps.logger.info({ runId, userId }, 'run deleted');
}

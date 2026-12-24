import {
  agentCalls,
  decisions,
  escalations,
  notifications,
  questions,
  runEvents,
  runMerges,
  runnerCommands,
  runs,
  sliceRepos,
  slices,
  sandboxes,
  taskAttempts,
  tasks,
  withTx,
} from '@graph-execution-cloud/db';
import { and, asc, eq, inArray, isNull, lt } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { deleteEndedCheckpoints } from './checkpoints.js';

/**
 * `purge_old_data` (daily, PRD 7.17, data model §5): a run that ended more than 30 days ago
 * keeps only its status, reasons, dates and `run_repos` (PR links, branches, which checks
 * ran). Everything else it owns is deleted, in the database and in object storage: its run
 * metrics too (`agent_calls`, `run_merges`, `task_attempts`, `slice_repos.diff_files`).
 * Notifications older than 30 days are deleted too.
 *
 * `usage_ledger.run_id` and `repo_setups.created_by_run_id` aren't touched: the run row stays.
 */

export const RETENTION_MS = 30 * 24 * 3600 * 1000;
const BATCH = 100;

export async function purgeOldData(
  deps: Deps,
): Promise<{ runs: number; notifications: number }> {
  const now = deps.clock.now();
  const cutoff = new Date(now.getTime() - RETENTION_MS);
  let purged = 0;

  for (;;) {
    const batch = await deps.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(lt(runs.endedAt, cutoff), isNull(runs.purgedAt)))
      .orderBy(asc(runs.endedAt))
      .limit(BATCH);
    if (batch.length === 0) break;

    for (const { id: runId } of batch) {
      const done = await withTx(deps.db, async (tx) => {
        const [run] = await tx
          .select({ purgedAt: runs.purgedAt })
          .from(runs)
          .where(eq(runs.id, runId))
          .for('update');
        if (!run || run.purgedAt) return false;
        await tx.delete(notifications).where(eq(notifications.runId, runId));
        await tx.delete(runEvents).where(eq(runEvents.runId, runId));
        await tx.delete(runnerCommands).where(eq(runnerCommands.runId, runId));
        await tx.delete(decisions).where(eq(decisions.runId, runId));
        // The run metrics (docs/prd/eval-metrics.md); the slices' changed files are paths of the
        // user's code, like the tasks' `diff_files`.
        await tx.delete(agentCalls).where(eq(agentCalls.runId, runId));
        await tx.delete(runMerges).where(eq(runMerges.runId, runId));
        await tx.delete(taskAttempts).where(eq(taskAttempts.runId, runId));
        await tx
          .update(sliceRepos)
          .set({ diffFiles: null })
          .where(
            inArray(
              sliceRepos.sliceId,
              tx.select({ id: slices.id }).from(slices).where(eq(slices.runId, runId)),
            ),
          );
        // `question_blocks` cascade with the questions, `task_deps` with the tasks.
        await tx.delete(questions).where(eq(questions.runId, runId));
        await tx.delete(escalations).where(eq(escalations.runId, runId));
        await tx.delete(tasks).where(eq(tasks.runId, runId));
        await tx.delete(sandboxes).where(eq(sandboxes.runId, runId));
        // The demo objects (`runs/<id>/demo/`) go with the prefix below; the GIF URLs stop working.
        await tx
          .update(slices)
          .set({ demo: null, demoGifToken: null })
          .where(eq(slices.runId, runId));
        await tx
          .update(runs)
          .set({
            prdText: '',
            checkpointRef: null,
            toolchainRef: null,
            signInUrl: null,
            signInUserCode: null,
            purgedAt: now,
            updatedAt: now,
          })
          .where(eq(runs.id, runId));
        return true;
      });
      if (!done) continue;
      purged++;
      try {
        await deps.store.deletePrefix(`runs/${runId}/`);
      } catch (err) {
        deps.logger.error(
          { err, runId },
          'purge_old_data: deleting the run’s stored objects failed',
        );
      }
    }
  }

  await deleteEndedCheckpoints(deps);

  const old = await deps.db
    .delete(notifications)
    .where(lt(notifications.createdAt, cutoff))
    .returning({ id: notifications.id });

  deps.logger.info(
    { runs: purged, notifications: old.length },
    'purged data older than 30 days',
  );
  return { runs: purged, notifications: old.length };
}

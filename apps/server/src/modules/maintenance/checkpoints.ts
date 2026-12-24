import { runs, slices } from '@graph-execution-cloud/db';
import { and, eq, inArray, isNotNull, isNull, lt, ne, or } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { JobHandler } from '../../worker/jobs.js';
import {
  OUT_OF_HOURS_RESUME_WINDOW_MS,
  RESUME_WINDOW_MS,
} from '../runs/resumable.js';

/**
 * A run's downloaded runtime versions (`runs.toolchain_ref`) are deleted when it ends, whatever
 * its status. Checkpoints (R11), the run's (`runs.checkpoint_ref`) and its slices' (`slices.checkpoint_ref`),
 * are deleted when a run ends, except a `cancelled` run's, which are kept 7 days for resume (R9).
 * `delete_checkpoint` runs when the run ends; `deleteEndedCheckpoints` (the purge job) sweeps up
 * what it missed and the cancelled runs past the window.
 */

async function dropCheckpoint(
  deps: Pick<Deps, 'db' | 'store' | 'logger' | 'clock'>,
  runId: string,
  key: string,
): Promise<void> {
  await deps.store.delete(key);
  await deps.db
    .update(runs)
    .set({ checkpointRef: null, updatedAt: deps.clock.now() })
    .where(and(eq(runs.id, runId), eq(runs.checkpointRef, key)));
}

async function dropToolchain(
  deps: Pick<Deps, 'db' | 'store' | 'clock'>,
  runId: string,
  key: string,
): Promise<void> {
  await deps.store.delete(key);
  await deps.db
    .update(runs)
    .set({ toolchainRef: null, updatedAt: deps.clock.now() })
    .where(and(eq(runs.id, runId), eq(runs.toolchainRef, key)));
}

async function dropSliceCheckpoint(
  deps: Pick<Deps, 'db' | 'store' | 'clock'>,
  sliceId: string,
  key: string,
): Promise<void> {
  await deps.store.delete(key);
  await deps.db
    .update(slices)
    .set({ checkpointRef: null, checkpointMergedTaskIds: null, updatedAt: deps.clock.now() })
    .where(and(eq(slices.id, sliceId), eq(slices.checkpointRef, key)));
}

/** The run's slices that still have a checkpoint. */
async function sliceCheckpoints(
  deps: Pick<Deps, 'db'>,
  runIds: string[],
): Promise<{ id: string; runId: string; key: string | null }[]> {
  if (runIds.length === 0) return [];
  return deps.db
    .select({ id: slices.id, runId: slices.runId, key: slices.checkpointRef })
    .from(slices)
    .where(and(inArray(slices.runId, runIds), isNotNull(slices.checkpointRef)));
}

export const deleteCheckpointJob: JobHandler<{ runId: string }> = async (
  { runId },
  deps,
) => {
  const [run] = await deps.db
    .select({
      status: runs.status,
      endedAt: runs.endedAt,
      checkpointRef: runs.checkpointRef,
      toolchainRef: runs.toolchainRef,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run?.endedAt) return;
  // The run's downloaded runtime versions go at the end, whatever the status: a resumed run
  // downloads them again in its new sandbox.
  if (run.toolchainRef) await dropToolchain(deps, runId, run.toolchainRef);
  if (run.status === 'cancelled') return;
  if (run.checkpointRef) await dropCheckpoint(deps, runId, run.checkpointRef);
  for (const s of await sliceCheckpoints(deps, [runId]))
    if (s.key) await dropSliceCheckpoint(deps, s.id, s.key);
};

/** Deletes the checkpoints (run and slice) of every ended run, a cancelled one's only after 7 days (30 for `out_of_hours`). */
export async function deleteEndedCheckpoints(deps: Deps): Promise<number> {
  const cutoff = new Date(deps.clock.now().getTime() - RESUME_WINDOW_MS);
  const outOfHoursCutoff = new Date(
    deps.clock.now().getTime() - OUT_OF_HOURS_RESUME_WINDOW_MS,
  );
  const due = and(
    isNotNull(runs.endedAt),
    or(
      ne(runs.status, 'cancelled'),
      and(
        or(isNull(runs.endReason), ne(runs.endReason, 'out_of_hours')),
        lt(runs.endedAt, cutoff),
      ),
      and(eq(runs.endReason, 'out_of_hours'), lt(runs.endedAt, outOfHoursCutoff)),
    ),
  );
  const rows = await deps.db
    .select({ id: runs.id, key: runs.checkpointRef })
    .from(runs)
    .where(and(isNotNull(runs.checkpointRef), due));
  let n = 0;
  for (const { id, key } of rows) {
    if (!key) continue;
    try {
      await dropCheckpoint(deps, id, key);
      n++;
    } catch (err) {
      deps.logger.error({ err, runId: id }, 'deleting a checkpoint failed');
    }
  }
  // Downloaded runtime versions: every ended run's, cancelled or not.
  const toolchains = await deps.db
    .select({ id: runs.id, key: runs.toolchainRef })
    .from(runs)
    .where(and(isNotNull(runs.toolchainRef), isNotNull(runs.endedAt)));
  for (const { id, key } of toolchains) {
    if (!key) continue;
    try {
      await dropToolchain(deps, id, key);
      n++;
    } catch (err) {
      deps.logger.error({ err, runId: id }, 'deleting a run’s runtime versions failed');
    }
  }
  const sliceRows = await deps.db
    .select({ id: slices.id, runId: slices.runId, key: slices.checkpointRef })
    .from(slices)
    .innerJoin(runs, eq(runs.id, slices.runId))
    .where(and(isNotNull(slices.checkpointRef), due));
  for (const s of sliceRows) {
    if (!s.key) continue;
    try {
      await dropSliceCheckpoint(deps, s.id, s.key);
      n++;
    } catch (err) {
      deps.logger.error({ err, runId: s.runId }, 'deleting a slice checkpoint failed');
    }
  }
  return n;
}

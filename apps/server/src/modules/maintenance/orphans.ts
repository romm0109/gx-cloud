import {
  LIVE_RUN_STATUSES,
  runs,
  sandboxes,
  slices,
  withTx,
} from '@graph-execution-cloud/db';
import { eq, inArray } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { ListedSandbox } from '../../providers/sandbox/types.js';
import { appendRunEvent } from '../events/service.js';
import { destroyAtProvider } from '../sandboxes/jobs.js';
import { queueGrant } from '../sandboxes/admission.js';

/**
 * `clean_orphan_sandboxes` (hourly): destroys the platform's sandboxes that no live run owns,
 * e.g. after a crash between `create` and saving its id, or when a destroy job was lost. A live
 * run owns only the newest generation of each `(run, job, slice)`, the same rule as the
 * watchdog's `checkSandboxes`, `claim()` and `replaceSandbox()`: a continued run's main g2 never
 * makes its first slice sandbox (g1) an orphan.
 */

/** A `creating` row younger than this may still be waiting for its sandbox's id. */
export const CREATE_IN_FLIGHT_MS = 10 * 60 * 1000;

const LIVE = new Set(['creating', 'running', 'paused']);

/** Why a sandbox was kept or destroyed (the `debug` line of each). */
export type SweepDecision =
  | 'newest'
  | 'create_in_flight'
  | 'older_generation'
  | 'ended_run'
  | 'no_row';

const kindKey = (runId: string, job: string, sliceId: string | null) =>
  `${runId}:${job}:${sliceId ?? ''}`;

export async function cleanOrphanSandboxes(
  deps: Deps,
): Promise<{ destroyed: number; kept: number }> {
  const listed = await deps.sandboxes.list();
  if (listed.length === 0) {
    deps.logger.info({ listed: 0, destroyed: 0, kept: 0 }, 'clean_orphan_sandboxes done');
    return { destroyed: 0, kept: 0 };
  }

  // Every sandbox row of the live runs (active, or recording the demo), plus the rows of the listed ids (any run).
  const activeRows = await deps.db
    .select({
      id: sandboxes.id,
      runId: sandboxes.runId,
      job: sandboxes.job,
      sliceId: sandboxes.sliceId,
      generation: sandboxes.generation,
      providerSandboxId: sandboxes.providerSandboxId,
      status: sandboxes.status,
      createdAt: sandboxes.createdAt,
    })
    .from(sandboxes)
    .innerJoin(runs, eq(runs.id, sandboxes.runId))
    .where(inArray(runs.status, [...LIVE_RUN_STATUSES]));
  const byProviderId = new Map(
    (
      await deps.db
        .select({
          id: sandboxes.id,
          runId: sandboxes.runId,
          job: sandboxes.job,
          sliceId: sandboxes.sliceId,
          generation: sandboxes.generation,
          status: sandboxes.status,
          providerSandboxId: sandboxes.providerSandboxId,
        })
        .from(sandboxes)
        .where(
          inArray(
            sandboxes.providerSandboxId,
            listed.map((l) => l.providerId),
          ),
        )
    ).map((r) => [r.providerSandboxId!, r]),
  );

  const newestGeneration = new Map<string, number>();
  for (const r of activeRows) {
    const key = kindKey(r.runId, r.job, r.sliceId);
    newestGeneration.set(key, Math.max(newestGeneration.get(key) ?? 0, r.generation));
  }
  const liveRunIds = new Set(activeRows.map((r) => r.runId));
  const now = deps.clock.now().getTime();

  const decide = (s: ListedSandbox): SweepDecision => {
    const row = activeRows.find((r) => r.providerSandboxId === s.providerId);
    if (row) {
      return LIVE.has(row.status) &&
        newestGeneration.get(kindKey(row.runId, row.job, row.sliceId)) === row.generation
        ? 'newest'
        : 'older_generation';
    }
    if (byProviderId.has(s.providerId)) return 'ended_run'; // A row of an ended run.
    // No row has this id yet: a create in flight for the same run, job, slice and generation.
    // A sandbox that doesn't say its job (made before the job labels) matches any job, as before.
    const inFlight = activeRows.some(
      (r) =>
        r.runId === s.runId &&
        r.generation === s.generation &&
        (s.job === null || (r.job === s.job && (r.sliceId ?? null) === (s.sliceId ?? null))) &&
        r.status === 'creating' &&
        r.providerSandboxId === null &&
        now - r.createdAt.getTime() < CREATE_IN_FLIGHT_MS,
    );
    if (inFlight) return 'create_in_flight';
    return liveRunIds.has(s.runId) ? 'no_row' : 'ended_run';
  };

  let destroyed = 0;
  for (const s of listed) {
    const decision = decide(s);
    const row = byProviderId.get(s.providerId);
    const fields = {
      runId: s.runId,
      sandboxId: row?.id ?? null,
      job: row?.job ?? s.job,
      sliceId: row?.sliceId ?? s.sliceId,
      generation: s.generation,
      providerId: s.providerId,
      decision,
    };
    if (decision === 'newest' || decision === 'create_in_flight') {
      deps.logger.debug(fields, 'clean_orphan_sandboxes: kept');
      continue;
    }
    try {
      await destroyAtProvider(deps, s.providerId);
    } catch (err) {
      deps.logger.warn({ err, ...fields }, 'clean_orphan_sandboxes: destroy failed');
      continue;
    }
    if (row && row.status !== 'destroyed') await markDestroyed(deps, row, liveRunIds.has(row.runId));
    destroyed++;
    deps.logger.debug(fields, 'clean_orphan_sandboxes: destroyed');
    deps.logger.info({ ...fields, reason: 'orphan_sweep' }, 'sandbox destroyed');
  }
  const kept = listed.length - destroyed;
  deps.logger.info({ listed: listed.length, destroyed, kept }, 'clean_orphan_sandboxes done');
  return { destroyed, kept };
}

/**
 * Marks the swept row `destroyed` (`orphan_sweep`). A row still live in a live run should never
 * be swept: when it is, a `warn` line and a `sandbox.lost` event make it visible, and the
 * watchdog's `slice_no_worker` check starts a building slice again.
 */
async function markDestroyed(
  deps: Deps,
  row: {
    id: string;
    runId: string;
    job: string;
    sliceId: string | null;
    generation: number;
    status: string;
    providerSandboxId: string | null;
  },
  runLive: boolean,
): Promise<void> {
  const at = deps.clock.now();
  await withTx(deps.db, async (tx) => {
    // Lock order: run → sandbox (the event below needs the run after the sandbox's update).
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, row.runId)).for('update');
    await tx
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: at, destroyReason: 'orphan_sweep', updatedAt: at })
      .where(eq(sandboxes.id, row.id));
    await queueGrant(tx, deps);
    if (!runLive || !LIVE.has(row.status)) return;
    deps.logger.warn(
      {
        runId: row.runId,
        sandboxId: row.id,
        job: row.job,
        sliceId: row.sliceId,
        generation: row.generation,
        providerId: row.providerSandboxId,
      },
      'clean_orphan_sandboxes: destroyed a live sandbox of a live run',
    );
    const [slice] = row.sliceId
      ? await tx.select({ seq: slices.seq }).from(slices).where(eq(slices.id, row.sliceId))
      : [];
    await appendRunEvent(tx, {
      runId: row.runId,
      type: 'sandbox.lost',
      data: {
        generation: row.generation,
        job: row.job,
        sliceSeq: slice?.seq ?? null,
        reason: 'orphan_sweep',
      },
    });
  });
}

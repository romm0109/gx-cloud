import { workerInstances } from '@graph-execution-cloud/db';
import { and, inArray, lt, notInArray, sql } from 'drizzle-orm';
import { makeWorkerUtils } from 'graphile-worker';
import type { Deps } from '../deps.js';
import { graphileLogger } from './logger.js';

/**
 * The Graphile workers of every worker process (R4.3). Each process keeps one `worker_instances`
 * row per worker id with a heartbeat; a worker whose heartbeat is older than `DEAD_WORKER_AFTER_MS`
 * (on `deps.clock`) was killed, and the job locks it holds are freed so the jobs run again
 * instead of waiting for Graphile's own 4-hour lock timeout.
 */

/** A worker whose heartbeat is older than this is dead. */
export const DEAD_WORKER_AFTER_MS = 2 * 60_000;
/** How often (real time) a process refreshes its workers' heartbeats. */
export const WORKER_HEARTBEAT_MS = 30_000;

/** This process's worker ids (`registerWorkers`): never freed, even with an old heartbeat. */
const ownWorkerIds = new Set<string>();

/** The worker ids this process registered. */
export function ownIds(): string[] {
  return [...ownWorkerIds];
}

/** The oldest heartbeat that still counts as alive, at `now`. */
export function liveSince(now: Date): Date {
  return new Date(now.getTime() - DEAD_WORKER_AFTER_MS);
}

async function upsert(deps: Deps, ids: string[], now: Date): Promise<void> {
  if (ids.length === 0) return;
  await deps.db
    .insert(workerInstances)
    .values(
      ids.map((workerId) => ({ workerId, startedAt: now, heartbeatAt: now })),
    )
    .onConflictDoUpdate({
      target: workerInstances.workerId,
      set: { heartbeatAt: sql`excluded.heartbeat_at` },
    });
}

/**
 * Registers `workerIds` (this process's Graphile worker ids; the collection may grow, as Graphile
 * replaces a worker that exited) and refreshes their heartbeat every 30 s of real time. `stop()`
 * ends the heartbeat and deletes this process's rows.
 */
export async function registerWorkers(
  deps: Deps,
  workerIds: Iterable<string>,
): Promise<{ stop(): Promise<void> }> {
  const current = () => [...workerIds];
  for (const id of current()) ownWorkerIds.add(id);
  await upsert(deps, current(), deps.clock.now());
  const timer = setInterval(() => {
    const ids = current();
    for (const id of ids) ownWorkerIds.add(id);
    upsert(deps, ids, deps.clock.now()).catch((err) =>
      deps.logger.error({ err }, 'worker heartbeat failed'),
    );
  }, WORKER_HEARTBEAT_MS);
  timer.unref();
  return {
    async stop() {
      clearInterval(timer);
      const ids = current();
      for (const id of ids) ownWorkerIds.delete(id);
      if (ids.length > 0)
        await deps.db
          .delete(workerInstances)
          .where(inArray(workerInstances.workerId, ids));
    },
  };
}

/**
 * Frees the job locks of every worker whose heartbeat is more than 2 minutes old (never one of
 * `own`) and deletes their rows. Returns the freed worker ids.
 */
export async function freeDeadWorkerLocks(
  deps: Deps,
  own: readonly string[] = ownIds(),
): Promise<string[]> {
  const cutoff = liveSince(deps.clock.now());
  const rows = await deps.db
    .select({ workerId: workerInstances.workerId })
    .from(workerInstances)
    .where(
      and(
        lt(workerInstances.heartbeatAt, cutoff),
        own.length > 0
          ? notInArray(workerInstances.workerId, [...own])
          : undefined,
      ),
    );
  const dead = rows.map((r) => r.workerId);
  if (dead.length === 0) return [];
  const utils = await makeWorkerUtils({
    pgPool: deps.pool,
    logger: graphileLogger(deps.logger),
  });
  try {
    await utils.forceUnlockWorkers(dead);
  } finally {
    await utils.release();
  }
  // One that came back meanwhile keeps its row.
  await deps.db
    .delete(workerInstances)
    .where(
      and(
        inArray(workerInstances.workerId, dead),
        lt(workerInstances.heartbeatAt, cutoff),
      ),
    );
  deps.logger.info({ workerIds: dead }, 'freed the job locks of dead workers');
  return dead;
}

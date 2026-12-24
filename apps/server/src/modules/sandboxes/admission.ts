import {
  ENDED_RUN_STATUSES,
  runs,
  sandboxes,
  sandboxRequests,
  slices,
  withTx,
  type Db,
  type SandboxRequest,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, or, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { opsAlert } from '../../lib/ops-alert.js';
import type { JobHandler } from '../../worker/jobs.js';
import { moveRun } from '../runs/state.js';
import { buildsInSliceSandboxes, isRelayHost } from './slice-mode.js';
import { readySlices, underSliceCap } from './slice-ready.js';
import { insertSandboxRow, type SandboxJobPayload } from './jobs.js';

/**
 * The global sandbox cap (PRD R5): at most `MAX_SANDBOXES` sandboxes (rows in `creating`,
 * `running` or `paused`, across all runs) exist at once. Every sandbox is asked for through
 * `requestSandbox`, which records a request in `sandbox_requests` and admits what fits. Pending
 * requests are granted in priority order (0 recovery, 1 started run, 2 new run), oldest first
 * within a priority; a new run is admitted only while more than `SANDBOX_NEW_RUN_HEADROOM` slots
 * are free. `grant_sandboxes` runs the admission again whenever a slot may have come free.
 *
 * A login relay's sandbox (`isRelayHost`) lives until its run ends while that run's slices need
 * slots of their own, so relays never take the last slot: with every slot held by one, no slice
 * could start and no run would ever end.
 */

/** Why a sandbox is asked for: its priority in the queue. */
export type SandboxRequestKind = 'recovery' | 'started' | 'new_run';

export const REQUEST_PRIORITY: Record<SandboxRequestKind, number> = {
  recovery: 0,
  started: 1,
  new_run: 2,
};
const NEW_RUN_PRIORITY = REQUEST_PRIORITY.new_run;

/** The key of `pg_advisory_xact_lock` that serializes every admission ("gx-sbx"). */
export const ADMISSION_LOCK_KEY = 0x67782d736278;

/** A request waiting longer than this writes `sandbox_queue_long`, at most once per hour. */
export const QUEUE_LONG_AFTER_MS = 15 * 60_000;
export const QUEUE_LONG_ALERT_EVERY_MS = 60 * 60_000;

const ENDED = new Set<string>(ENDED_RUN_STATUSES);
const COUNTED = ['creating', 'running', 'paused'] as const;

export type AdmissionDeps = Pick<Deps, 'jobs' | 'config' | 'clock' | 'logger'>;

const pending = and(isNull(sandboxRequests.grantedAt), isNull(sandboxRequests.cancelledAt));

/**
 * Asks for the sandbox `payload` describes (a `create_sandbox` payload, queued under `jobKey`
 * when granted). Under the cap it's admitted at once, in `tx`: its row is inserted (`creating`)
 * and `create_sandbox` queued. Over the cap the request waits for `grant_sandboxes`. A request for
 * a sandbox already asked for and still waiting isn't recorded twice.
 */
export async function requestSandbox(
  tx: Tx,
  deps: AdmissionDeps,
  kind: SandboxRequestKind,
  payload: SandboxJobPayload,
  { jobKey }: { jobKey: string },
): Promise<{ admitted: boolean }> {
  await lockAdmission(tx);
  const job = payload.job ?? 'main';
  const sliceId = payload.sliceId ?? null;
  const priority = REQUEST_PRIORITY[kind];
  const sameSlice = sliceId
    ? eq(sandboxRequests.sliceId, sliceId)
    : isNull(sandboxRequests.sliceId);

  // Its row exists already (asked for again after its grant): the create job is idempotent and
  // finishes a creation a crash cut short, and the row has its slot.
  const [row] = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, payload.runId),
        eq(sandboxes.job, job),
        sliceId ? eq(sandboxes.sliceId, sliceId) : isNull(sandboxes.sliceId),
        eq(sandboxes.generation, payload.generation),
      ),
    )
    .limit(1);
  if (row) {
    await deps.jobs.add(tx, 'create_sandbox', payload, { jobKey });
    return { admitted: true };
  }

  const [waiting] = await tx
    .select()
    .from(sandboxRequests)
    .where(
      and(
        eq(sandboxRequests.runId, payload.runId),
        eq(sandboxRequests.job, job),
        sameSlice,
        eq(sandboxRequests.generation, payload.generation),
        pending,
      ),
    )
    .limit(1);
  let id: string;
  if (waiting) {
    id = waiting.id;
    // It keeps its place; a more urgent reason moves it up.
    if (priority < waiting.priority)
      await tx
        .update(sandboxRequests)
        .set({ priority })
        .where(eq(sandboxRequests.id, id));
  } else {
    const [inserted] = await tx
      .insert(sandboxRequests)
      .values({
        runId: payload.runId,
        job,
        sliceId,
        generation: payload.generation,
        priority,
        payload: payload as unknown as Record<string, unknown>,
        jobKey,
        requestedAt: deps.clock.now(),
      })
      .returning({ id: sandboxRequests.id });
    id = inserted!.id;
  }

  await admit(tx, deps);
  const [after] = await tx
    .select({ grantedAt: sandboxRequests.grantedAt })
    .from(sandboxRequests)
    .where(eq(sandboxRequests.id, id));
  const admitted = Boolean(after?.grantedAt);
  if (!admitted)
    deps.logger.info(
      { runId: payload.runId, job, sliceId, generation: payload.generation, kind },
      'sandbox request waits for a free slot',
    );
  return { admitted };
}

/** How many slots login relays may hold: all but one (with a cap of 1 there is no slot to spare). */
const relayLimit = (cap: number): number => (cap > 0 ? Math.max(1, cap - 1) : Infinity);

/** How many live sandboxes are login relays. */
async function countRelays(tx: Tx): Promise<number> {
  const rows = await tx
    .select({ job: sandboxes.job, provider: runs.provider, accessMode: runs.accessMode })
    .from(sandboxes)
    .innerJoin(runs, eq(runs.id, sandboxes.runId))
    .where(inArray(sandboxes.status, [...COUNTED]));
  return rows.filter((r) => isRelayHost(r, r)).length;
}

async function lockAdmission(tx: Tx): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(${ADMISSION_LOCK_KEY}::bigint)`);
}

/**
 * Admits the pending requests that fit under the cap, in order, in `tx` (which it locks for
 * admission). Returns how many were granted.
 */
export async function admit(tx: Tx, deps: AdmissionDeps): Promise<number> {
  await lockAdmission(tx);
  const cap = deps.config.MAX_SANDBOXES;
  const headroom = deps.config.SANDBOX_NEW_RUN_HEADROOM;
  let free = Infinity;
  if (cap > 0) {
    const [{ n } = { n: 0 }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(sandboxes)
      .where(inArray(sandboxes.status, [...COUNTED]));
    free = cap - n;
  }
  const maxRelays = relayLimit(cap);
  let relays = cap > 0 ? await countRelays(tx) : 0;
  const queue = await tx
    .select()
    .from(sandboxRequests)
    .where(pending)
    .orderBy(
      asc(sandboxRequests.priority),
      asc(sandboxRequests.requestedAt),
      asc(sandboxRequests.id),
    );
  let granted = 0;
  // Strict order within a priority: once one waits, the later ones of its priority wait too.
  const blocked = new Set<number>();
  for (const request of queue) {
    if (blocked.has(request.priority)) continue;
    const fits = (slots: number) =>
      request.priority === NEW_RUN_PRIORITY ? slots > headroom : slots > 0;
    // Its run is locked by another transaction (which may be waiting for this lock): not touched
    // now, but its slot is kept for it so nothing behind it takes it. Never waited for: a lock
    // wait here, under the admission lock, could deadlock.
    const [run] = await tx
      .select({
        status: runs.status,
        cancelRequestedAt: runs.cancelRequestedAt,
        stepStartedAt: runs.stepStartedAt,
        provider: runs.provider,
        accessMode: runs.accessMode,
      })
      .from(runs)
      .where(eq(runs.id, request.runId))
      .for('update', { skipLocked: true });
    if (!run) {
      blocked.add(request.priority);
      if (fits(free)) free -= 1;
      continue;
    }
    // A cancelled run starts no slice or demo sandbox (R9); an ended one none at all.
    if (
      ENDED.has(run.status) ||
      (request.job !== 'main' && run.cancelRequestedAt) ||
      !(await sliceStillWants(tx, request))
    ) {
      await tx
        .update(sandboxRequests)
        .set({ cancelledAt: deps.clock.now() })
        .where(eq(sandboxRequests.id, request.id));
      continue;
    }
    if (!fits(free)) {
      blocked.add(request.priority);
      continue;
    }
    // It waits for another relay to end, not for a slot: what's behind it goes on.
    const relay = isRelayHost(run, request);
    if (relay && relays >= maxRelays) continue;
    await grant(tx, deps, request);
    if (relay) relays += 1;
    // A queued run leaves the queue with its main sandbox: its step clock starts now.
    if (run.status === 'queued' && request.job === 'main')
      await moveRun(tx, request.runId, 'starting', {}, { logger: deps.logger, now: deps.clock.now() });
    else await skipWaitInStep(tx, deps, request, run);
    free -= 1;
    granted += 1;
  }
  return granted;
}

/**
 * Whether the request's slice still needs its sandbox: a slice sandbox while the slice isn't
 * final (passed, failed or skipped), a demo sandbox while the slice wasn't skipped or failed
 * (the demo's own create checks the rest, `demo-jobs.ts`).
 */
async function sliceStillWants(tx: Tx, request: SandboxRequest): Promise<boolean> {
  if (!request.sliceId || (request.job !== 'slice' && request.job !== 'demo')) return true;
  const [slice] = await tx
    .select({ state: slices.state })
    .from(slices)
    .where(eq(slices.id, request.sliceId));
  if (!slice) return false;
  if (request.job === 'demo') return !GAVE_UP_SLICE_STATES.has(slice.state);
  return !GAVE_UP_SLICE_STATES.has(slice.state) && slice.state !== 'passed';
}

const GAVE_UP_SLICE_STATES = new Set<string>(['failed', 'skipped']);

/** The run steps whose limit (`checkStep`) doesn't count the time a sandbox waited for a slot. */
const TIMED_STEPS = new Set<string>(['setting_up', 'planning', 'recovering', 'running']);

/**
 * No clock while waiting for a slot (R5): when a started run's request is granted, its step's
 * limit counts on from where it was when the request was made. `running`'s limit is about
 * progress: it counts from the grant.
 */
async function skipWaitInStep(
  tx: Tx,
  deps: AdmissionDeps,
  request: SandboxRequest,
  run: { status: string; stepStartedAt: Date | null },
): Promise<void> {
  if (!TIMED_STEPS.has(run.status) || !run.stepStartedAt) return;
  const now = deps.clock.now();
  const before = run.stepStartedAt.getTime();
  const elapsedBeforeWait = Math.max(0, request.requestedAt.getTime() - before);
  const next = run.status === 'running' ? now.getTime() : now.getTime() - elapsedBeforeWait;
  if (next <= before) return;
  await tx
    .update(runs)
    .set({ stepStartedAt: new Date(next) })
    .where(eq(runs.id, request.runId));
  run.stepStartedAt = new Date(next);
}

/**
 * Whether the run has a sandbox request waiting for a free slot (R5): its step's clock doesn't
 * tick meanwhile.
 */
export async function hasPendingRequest(db: Db | Tx, runId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: sandboxRequests.id })
    .from(sandboxRequests)
    .where(and(eq(sandboxRequests.runId, runId), pending))
    .limit(1);
  return Boolean(row);
}

/**
 * The place in the sandbox queue of the run's pending main sandbox request (R5): 1 + the pending
 * requests granted before it (a lower priority number, or the same priority and older). Null
 * when the run has no pending main request.
 */
export async function queuePosition(db: Db | Tx, runId: string): Promise<number | null> {
  const [own] = await db
    .select()
    .from(sandboxRequests)
    .where(
      and(
        eq(sandboxRequests.runId, runId),
        eq(sandboxRequests.job, 'main'),
        isNull(sandboxRequests.sliceId),
        pending,
      ),
    )
    .orderBy(asc(sandboxRequests.requestedAt))
    .limit(1);
  if (!own) return null;
  // The admission's order: priority, then requested_at, then id.
  const [{ n } = { n: 0 }] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(sandboxRequests)
    .where(
      and(
        pending,
        or(
          lt(sandboxRequests.priority, own.priority),
          and(
            eq(sandboxRequests.priority, own.priority),
            or(
              lt(sandboxRequests.requestedAt, own.requestedAt),
              and(
                eq(sandboxRequests.requestedAt, own.requestedAt),
                lt(sandboxRequests.id, own.id),
              ),
            ),
          ),
        ),
      ),
    );
  return 1 + n;
}

/**
 * The run's slices waiting for a sandbox (R5): a request waiting for a free slot of the global
 * cap, or a ready slice held back by the per-run cap `sliceCap` (`SLICE_SANDBOXES_PER_RUN`).
 */
export async function slicesWaitingForSandbox(
  db: Db | Tx,
  runId: string,
  sliceCap = 0,
): Promise<Set<string>> {
  const rows = await db
    .selectDistinct({ sliceId: sandboxRequests.sliceId })
    .from(sandboxRequests)
    .where(and(eq(sandboxRequests.runId, runId), isNotNull(sandboxRequests.sliceId), pending));
  const waiting = new Set(rows.map((r) => r.sliceId!));
  if (sliceCap === 0) return waiting;
  const [run] = await db
    .select({ status: runs.status, provider: runs.provider, accessMode: runs.accessMode })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run || run.status !== 'running' || !buildsInSliceSandboxes(run)) return waiting;
  const [sliceRows, boxes] = await Promise.all([
    db.select().from(slices).where(eq(slices.runId, runId)),
    db
      .select({ sliceId: sandboxes.sliceId })
      .from(sandboxes)
      .where(
        and(
          eq(sandboxes.runId, runId),
          eq(sandboxes.job, 'slice'),
          inArray(sandboxes.status, COUNTED),
          isNull(sandboxes.destroyedAt),
        ),
      ),
  ]);
  const have = new Set(boxes.map((b) => b.sliceId!).filter(Boolean));
  if (underSliceCap(sliceCap, have.size)) return waiting;
  for (const s of readySlices(sliceRows, have)) waiting.add(s.id);
  return waiting;
}

/**
 * Cancels the run's pending sandbox requests (a cancel, R5): a later grant creates nothing for
 * them. `keepMain`: the main sandbox's request stays (a cancelled run that still publishes).
 */
export async function cancelPendingRequests(
  tx: Tx,
  deps: Pick<Deps, 'clock'>,
  runId: string,
  { keepMain = false }: { keepMain?: boolean } = {},
): Promise<void> {
  await tx
    .update(sandboxRequests)
    .set({ cancelledAt: deps.clock.now() })
    .where(
      and(
        eq(sandboxRequests.runId, runId),
        pending,
        keepMain ? sql`${sandboxRequests.job} <> 'main'` : undefined,
      ),
    );
}

/** Grants `request`: its sandbox row (`creating`, counted from now on) and its `create_sandbox` job. */
async function grant(tx: Tx, deps: AdmissionDeps, request: SandboxRequest): Promise<void> {
  const payload = request.payload as unknown as SandboxJobPayload;
  await tx
    .update(sandboxRequests)
    .set({ grantedAt: deps.clock.now() })
    .where(eq(sandboxRequests.id, request.id));
  await insertSandboxRow(tx, deps, payload);
  await deps.jobs.add(tx, 'create_sandbox', payload, { jobKey: request.jobKey });
  deps.logger.info(
    {
      runId: request.runId,
      job: request.job,
      sliceId: request.sliceId,
      generation: request.generation,
      priority: request.priority,
      waitedMs: deps.clock.now().getTime() - request.requestedAt.getTime(),
    },
    'sandbox request granted',
  );
}

/** Queues `grant_sandboxes` (one at a time): a slot of the cap may have come free. */
export async function queueGrant(tx: Tx | Db, deps: Pick<Deps, 'jobs'>): Promise<void> {
  await deps.jobs.add(tx, 'grant_sandboxes', {}, { jobKey: 'grant_sandboxes' });
}

/** Admits pending sandbox requests until nothing more fits. */
export async function grantSandboxes(deps: Pick<Deps, 'db'> & AdmissionDeps): Promise<number> {
  return withTx(deps.db, (tx) => admit(tx, deps));
}

export const grantSandboxesJob: JobHandler<object> = async (_payload, deps) => {
  const granted = await grantSandboxes(deps);
  if (granted > 0) deps.logger.info({ granted }, 'grant_sandboxes: requests granted');
};

/**
 * One `ops_alert` (`sandbox_queue_long`) while some request has waited longer than
 * `QUEUE_LONG_AFTER_MS`, at most once per `QUEUE_LONG_ALERT_EVERY_MS` (on `deps.clock`). The
 * alerted request keeps the time in `alerted_at`.
 */
export async function checkQueueLong(deps: Pick<Deps, 'db' | 'clock' | 'logger' | 'config'>): Promise<boolean> {
  const now = deps.clock.now();
  const [oldest] = await deps.db
    .select()
    .from(sandboxRequests)
    .where(
      and(pending, lt(sandboxRequests.requestedAt, new Date(now.getTime() - QUEUE_LONG_AFTER_MS))),
    )
    .orderBy(asc(sandboxRequests.requestedAt))
    .limit(1);
  if (!oldest) return false;
  const [last] = await deps.db
    .select({ at: sandboxRequests.alertedAt })
    .from(sandboxRequests)
    .where(isNotNull(sandboxRequests.alertedAt))
    .orderBy(desc(sandboxRequests.alertedAt))
    .limit(1);
  if (last?.at && now.getTime() - last.at.getTime() < QUEUE_LONG_ALERT_EVERY_MS) return false;
  const [{ n } = { n: 0 }] = await deps.db
    .select({ n: sql<number>`count(*)::int` })
    .from(sandboxRequests)
    .where(pending);
  opsAlert(deps.logger, {
    runId: oldest.runId,
    job: oldest.job,
    check: 'sandbox_queue_long',
    kind: 'ours',
    cause: `A sandbox request has waited ${Math.round((now.getTime() - oldest.requestedAt.getTime()) / 60_000)} minutes for a free slot (${n} waiting, MAX_SANDBOXES=${deps.config.MAX_SANDBOXES}).`,
  });
  await deps.db
    .update(sandboxRequests)
    .set({ alertedAt: now })
    .where(eq(sandboxRequests.id, oldest.id));
  return true;
}

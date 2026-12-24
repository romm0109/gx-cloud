import {
  ACTIVE_RUN_STATUSES,
  ENDED_RUN_STATUSES,
  runnerCommands,
  runs,
  sandboxes,
  sandboxRequests,
  sliceRepos,
  slices,
  tasks,
  withTx,
  workerInstances,
  type Tx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, desc, eq, inArray, isNotNull, isNull, lt, ne, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { opsAlert, type OpsAlertCheck } from '../../lib/ops-alert.js';
import { notify } from '../notifications/service.js';
import { hasOpenQuestion } from '../questions/service.js';
import { syncRunAiWait } from '../runs/ai-wait.js';
import { endRun } from '../runs/service.js';
import {
  RECOVERY_FAILED_DETAIL,
  recoverRun,
  type RecoveryReason,
} from '../sandboxes/recovery.js';
import { destroyAtProvider, SANDBOX_MAX_LIFETIME_SECONDS } from '../sandboxes/jobs.js';
import { endPublishGaveUp, runDuePublishRetries } from '../prs/slice-publish.js';
import type { SandboxRow } from '../sandboxes/service.js';
import { scheduleSlices } from '../sandboxes/slice-jobs.js';
import { isColdPaused } from '../sandboxes/pause-jobs.js';
import { probeRelay } from '../../egress/relay.js';
import {
  buildsInMainSandbox,
  buildsInSliceSandboxes,
  usesLoginRelay,
} from '../sandboxes/slice-mode.js';
import { restartLoginRelay } from '../sandboxes/relay-restart.js';
import { replaceSandbox, settleSlicedRun } from '../sandboxes/slice-recovery.js';
import { freeDeadWorkerLocks, liveSince } from '../../worker/instances.js';
import { checkQueueLong, grantSandboxes, hasPendingRequest, queueGrant } from '../sandboxes/admission.js';
import { checkDeadlines } from './service.js';

/**
 * The watchdog (R5), run every minute. For each non-ended run it checks every live sandbox
 * (hello, silence, process exit, step deadline), the run's step, and that someone is working on it
 * (`no_worker`); for each ended run it destroys any live sandbox. Every deadline reads
 * `deps.clock`. One trip writes exactly one `ops_alert`; a sandbox marked `lost` is never checked
 * again, so a kill never alerts twice. Each part is isolated so one failure doesn't skip the rest.
 * For `BOOT_GRACE_SECONDS` after this process booted (`inBootGrace`) the checks a server's own
 * downtime would trip (`silent`, `exited`, `hello_timeout`, `relay_down`, `no_worker`,
 * `slice_no_worker`) stand down; after it, quiet time counts from boot at the earliest.
 * `dead_workers` frees the job locks of killed worker processes every round, grace or not (R4.3),
 * and `lifetime` destroys sandboxes past their 48 h lifetime, grace or not (PRD R3).
 */

const MIN = 60_000;

/** The run steps' limits (R5). The sandbox limits are `config` (`SANDBOX_BOOT_TIMEOUT_SECONDS`, `DEAD_SANDBOX_AFTER_SECONDS`). */
export const STEP_LIMITS_MS = {
  setting_up: 60 * MIN,
  planning: 45 * MIN,
  /** `running` with no task, check, merge or slice event. */
  no_progress: 20 * MIN,
  recovering: 20 * MIN,
  opening_prs: 6 * 60 * MIN,
  /** `signing_in` ends at 30 min (`sign-in.ts`); the reminder comes at 15. */
  sign_in_reminder: 15 * MIN,
} as const;

const LIVE = ['creating', 'running'] as const;
const LIVE_OR_PAUSED = ['creating', 'running', 'paused'] as const;
/** Jobs that clean up after a run, not work on it: they don't count as "someone is working". */
const HOUSEKEEPING_JOBS = ['destroy_sandbox', 'delete_checkpoint', 'pause_sandbox'];

/**
 * The queued work jobs (`j`, joined to its task `t`) that count as "someone is working": not
 * housekeeping, not permanently failed, and not locked by a worker with no fresh
 * `worker_instances` heartbeat (a killed worker; `freeDeadWorkerLocks` frees its locks).
 */
const liveWorkJob = (now: Date) =>
  sql`t.identifier not in (${sql.join(
    HOUSEKEEPING_JOBS.map((j) => sql`${j}`),
    sql`, `,
  )}) and j.attempts < j.max_attempts and (j.locked_by is null or exists (select 1 from ${workerInstances} w where w.worker_id = j.locked_by and w.heartbeat_at >= ${liveSince(now).toISOString()}::timestamptz))`;

/** A `sandbox_requests` row `q` still waiting for a slot, as SQL. */
const pendingRequest = sql`q.granted_at is null and q.cancelled_at is null`;

/** Whether this process booted less than `BOOT_GRACE_SECONDS` ago (on `deps.clock`). */
export function inBootGrace(deps: Deps, now: Date = deps.clock.now()): boolean {
  return now.getTime() - deps.bootedAt.getTime() < deps.config.BOOT_GRACE_SECONDS * 1000;
}

export async function watchdog(deps: Deps): Promise<void> {
  const parts: [string, () => Promise<unknown>][] = [
    ['deadlines', () => checkDeadlines(deps)],
    ['ended_runs', () => destroyEndedRunsSandboxes(deps)],
    // Not in the boot grace's list: a sandbox's age doesn't depend on the server being up.
    ['lifetime', () => checkLifetime(deps)],
    ['sandboxes', () => checkSandboxes(deps)],
    ['steps', () => checkSteps(deps)],
    // Not in the boot grace's list: freeing a killed worker's locks is wanted right away (R4.3).
    ['dead_workers', () => freeDeadWorkerLocks(deps)],
    ['no_worker', () => checkNoWorker(deps)],
    ['slice_no_worker', () => checkSliceNoWorker(deps)],
    ['long_tasks', () => warnLongTasks(deps)],
    ['relay', () => checkRelays(deps)],
    ['publish_retries', () => runDuePublishRetries(deps)],
    // After every part that may have freed a slot of the sandbox cap (R5).
    ['grant_sandboxes', () => grantSandboxes(deps)],
    ['sandbox_queue', () => checkQueueLong(deps)],
  ];
  for (const [name, part] of parts) {
    try {
      await part();
    } catch (err) {
      deps.logger.error({ err, part: name }, 'watchdog part failed');
    }
  }
}

/* ---------------- Ended runs ---------------- */

/** An ended run keeps no sandbox: any that is still live is destroyed and marked `destroyed`. */
export async function destroyEndedRunsSandboxes(deps: Deps): Promise<void> {
  const rows = await deps.db
    .select({ sandbox: sandboxes })
    .from(sandboxes)
    .innerJoin(runs, eq(runs.id, sandboxes.runId))
    .where(
      and(
        inArray(runs.status, [...ENDED_RUN_STATUSES]),
        inArray(sandboxes.status, [...LIVE_OR_PAUSED]),
      ),
    );
  for (const { sandbox } of rows) {
    try {
      if (sandbox.providerSandboxId)
        await destroyAtProvider(deps, sandbox.providerSandboxId);
      const now = deps.clock.now();
      await deps.db
        .update(sandboxes)
        .set({
          status: 'destroyed',
          destroyedAt: sandbox.destroyedAt ?? now,
          destroyReason: sandbox.destroyReason ?? 'run_ended',
          updatedAt: now,
        })
        .where(eq(sandboxes.id, sandbox.id));
      await queueGrant(deps.db, deps);
      deps.logger.info(
        {
          runId: sandbox.runId,
          sandboxId: sandbox.id,
          generation: sandbox.generation,
          job: sandbox.job,
          sliceId: sandbox.sliceId,
          providerId: sandbox.providerSandboxId,
          reason: sandbox.destroyReason ?? 'run_ended',
        },
        'sandbox destroyed',
      );
    } catch (err) {
      deps.logger.error(
        { err, runId: sandbox.runId, sandboxId: sandbox.id },
        'destroying a leftover sandbox failed',
      );
    }
  }
}

/* ---------------- Lifetime ---------------- */

/**
 * Lock 1 of the 48 h sandbox lifetime (PRD R3; lock 2 is `timeout` in the sandbox): each live or
 * paused sandbox of an active run created more than `SANDBOX_MAX_LIFETIME_SECONDS` ago is
 * destroyed with `destroy_reason = 'lifetime'`. The newest one of its job is first marked lost
 * through the usual recovery (main: `recoverRun`, slice and demo: `replaceSandbox`), so
 * `MAX_RECOVERIES` applies, with one `ops_alert` (`lifetime`) per trip.
 */
export async function checkLifetime(deps: Deps): Promise<void> {
  const now = deps.clock.now();
  const before = new Date(now.getTime() - SANDBOX_MAX_LIFETIME_SECONDS * 1000);
  const rows = await deps.db
    .select({ sandbox: sandboxes })
    .from(sandboxes)
    .innerJoin(runs, eq(runs.id, sandboxes.runId))
    .where(
      and(
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        inArray(sandboxes.status, [...LIVE_OR_PAUSED]),
        isNull(sandboxes.destroyedAt),
        lt(sandboxes.createdAt, before),
      ),
    );
  for (const { sandbox } of rows) {
    try {
      await expireSandbox(deps, sandbox);
    } catch (err) {
      deps.logger.error(
        { err, runId: sandbox.runId, sandboxId: sandbox.id },
        'destroying a sandbox past its lifetime failed',
      );
    }
  }
}

async function expireSandbox(deps: Deps, sandbox: SandboxRow): Promise<void> {
  const hours = Math.round(SANDBOX_MAX_LIFETIME_SECONDS / 3600);
  const cause = `The sandbox reached its ${hours} h lifetime.`;
  const still = await withTx(deps.db, async (tx) => {
    // Lock order: run → sandbox.
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, sandbox.runId)).for('update');
    const [row] = await tx
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.id, sandbox.id))
      .for('update');
    if (!row || row.destroyedAt || !(LIVE_OR_PAUSED as readonly string[]).includes(row.status))
      return null;
    // Only the newest sandbox of its job carries the work: an older one left alive is just destroyed.
    if (await claim(tx, row, LIVE_OR_PAUSED)) {
      alertTrip(deps, row, 'lifetime', cause, row.job === 'demo' ? 'demo' : undefined);
      if (row.job === 'main')
        await recoverRun(tx, deps, row.runId, 'lifetime', row.generation, cause);
      else await replaceSandbox(tx, deps, row.id, 'lifetime', 'lifetime');
    }
    // After the recovery, which may have set `replaced`: the destroy job keeps this reason.
    await tx
      .update(sandboxes)
      .set({ destroyReason: 'lifetime', updatedAt: deps.clock.now() })
      .where(eq(sandboxes.id, row.id));
    return row;
  });
  if (!still) return;
  // No provider call holds a lock: the sandbox is destroyed once the recovery is committed.
  if (still.providerSandboxId) await destroyAtProvider(deps, still.providerSandboxId);
  const now = deps.clock.now();
  const [done] = await deps.db
    .update(sandboxes)
    .set({
      status: 'destroyed',
      destroyedAt: sql`coalesce(${sandboxes.destroyedAt}, ${now.toISOString()}::timestamptz)`,
      destroyReason: 'lifetime',
      updatedAt: now,
    })
    .where(and(eq(sandboxes.id, still.id), ne(sandboxes.status, 'destroyed')))
    .returning({ waitingForAiSince: sandboxes.waitingForAiSince });
  // The recovery's `destroy_sandbox` job may have marked it first: that one logged the destroy.
  if (!done) return;
  await queueGrant(deps.db, deps);
  // A destroyed sandbox doesn't keep the run waiting for the AI provider.
  if (done.waitingForAiSince)
    await withTx(deps.db, (tx) => syncRunAiWait(tx, still.runId, now));
  deps.logger.info(
    {
      runId: still.runId,
      sandboxId: still.id,
      generation: still.generation,
      job: still.job,
      sliceId: still.sliceId,
      providerId: still.providerSandboxId,
      reason: 'lifetime',
    },
    'sandbox destroyed',
  );
}

/* ---------------- Sandboxes ---------------- */

interface Trip {
  check: OpsAlertCheck;
  cause: string;
  reason: RecoveryReason;
}

/** The provider is asked about a sandbox only once it has been quiet for longer than this. */
const ASK_PROVIDER_AFTER_MS = MIN;

/** What is wrong with a live sandbox, or null. Marks one that the provider says is paused. */
async function tripOf(
  deps: Deps,
  sandbox: SandboxRow,
  now: Date,
  waitingForUser = false,
): Promise<Trip | null> {
  // In the boot grace only the step deadline applies: the quiet may be the server's own downtime.
  const grace = inBootGrace(deps, now);
  // Quiet time counts from boot at the earliest: a sandbox can't report to a server that is down.
  const quietSince = Math.max(
    (sandbox.lastSeenAt ?? sandbox.createdAt).getTime(),
    deps.bootedAt.getTime(),
  );
  const quietMs = now.getTime() - quietSince;
  // One that never said hello may still be booting: only the hello timeout applies to it.
  const state =
    !grace &&
    sandbox.providerSandboxId &&
    sandbox.lastSeenAt !== null &&
    quietMs > ASK_PROVIDER_AFTER_MS
      ? await deps.sandboxes.state(sandbox.providerSandboxId).catch(() => null)
      : null;
  if (state === 'paused') {
    // Paused sandboxes don't report: they are left alone (and no longer checked).
    await deps.db
      .update(sandboxes)
      .set({ status: 'paused', updatedAt: now })
      .where(and(eq(sandboxes.id, sandbox.id), inArray(sandboxes.status, [...LIVE])));
    return null;
  }
  if (state === 'stopped' || state === 'missing')
    return {
      check: 'exited',
      cause: `The sandbox's process exited (${state}).`,
      reason: 'sandbox_lost',
    };
  if (grace) {
    // Nothing but the step deadline below.
  } else if (sandbox.lastSeenAt === null) {
    const waited = now.getTime() - sandbox.createdAt.getTime();
    if (waited > deps.config.SANDBOX_BOOT_TIMEOUT_SECONDS * 1000)
      return {
        check: 'hello_timeout',
        cause: `The sandbox didn't say hello within ${Math.round(deps.config.SANDBOX_BOOT_TIMEOUT_SECONDS / 60)} minutes.`,
        reason: 'sandbox_unresponsive',
      };
  } else if (!waitingForUser) {
    // A run waiting for the user is quiet on purpose (its sandboxes are being paused). A sandbox
    // waiting for the AI provider sends no event for hours but keeps its heartbeat (`last_seen_at`):
    // it trips only once that goes quiet too.
    const silent = quietMs;
    if (silent > deps.config.DEAD_SANDBOX_AFTER_SECONDS * 1000)
      return {
        check: 'silent',
        cause: `The sandbox sent no event or heartbeat for ${Math.round(silent / MIN)} minutes.`,
        reason: 'sandbox_unresponsive',
      };
  }
  // Waiting for the AI provider stops the step's clock (`ai_resumed` moves the deadline on).
  if (
    !waitingForUser &&
    !sandbox.waitingForAiSince &&
    sandbox.stepDeadlineAt &&
    now.getTime() > sandbox.stepDeadlineAt.getTime()
  )
    return {
      check: 'step_deadline',
      cause:
        sandbox.job === 'demo'
          ? 'The demo took longer than 40 minutes.'
          : 'The sandbox went past its step deadline.',
      reason: 'sandbox_unresponsive',
    };
  return null;
}

/** Checks each run's newest live sandboxes and replaces the ones that tripped. */
export async function checkSandboxes(deps: Deps): Promise<void> {
  const now = deps.clock.now();
  const newer = sql`exists (select 1 from ${sandboxes} s2 where s2.run_id = ${sandboxes.runId} and s2.job = ${sandboxes.job} and s2.slice_id is not distinct from ${sandboxes.sliceId} and s2.generation > ${sandboxes.generation})`;
  const rows = await deps.db
    .select({ sandbox: sandboxes, runStatus: runs.status })
    .from(sandboxes)
    .innerJoin(runs, eq(runs.id, sandboxes.runId))
    .where(
      and(
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        inArray(sandboxes.status, [...LIVE]),
        isNull(sandboxes.destroyedAt),
        sql`not ${newer}`,
      ),
    );
  for (const { sandbox, runStatus } of rows) {
    try {
      const trip = await tripOf(deps, sandbox, now, runStatus === 'waiting_for_you');
      if (trip) await replace(deps, sandbox, trip);
    } catch (err) {
      deps.logger.error(
        { err, runId: sandbox.runId, sandboxId: sandbox.id },
        'checking a sandbox failed',
      );
    }
  }
}

/**
 * Locks the run, then the sandbox, and says whether it is still the one the watchdog saw: live (in
 * `statuses`), not marked `lost`, with no newer generation. Whoever gets `true` writes the trip's
 * one alert, then acts.
 */
async function claim(
  tx: Tx,
  sandbox: SandboxRow,
  statuses: readonly string[] = LIVE,
): Promise<boolean> {
  await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, sandbox.runId)).for('update');
  const [row] = await tx
    .select()
    .from(sandboxes)
    .where(eq(sandboxes.id, sandbox.id))
    .for('update');
  if (!row || row.destroyedAt || !statuses.includes(row.status)) return false;
  const [newer] = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, row.runId),
        eq(sandboxes.job, row.job),
        row.sliceId ? eq(sandboxes.sliceId, row.sliceId) : isNull(sandboxes.sliceId),
        sql`${sandboxes.generation} > ${row.generation}`,
      ),
    )
    .limit(1);
  return !newer;
}

/**
 * Replaces the sandbox that tripped (main: `recoverRun`, slice: `replaceSandbox`; a demo
 * sandbox's trip is a failed demo attempt, `replaceSandbox` too). The
 * trip's one `ops_alert` is written before the replacement, unless someone else got there first.
 */
async function replace(deps: Deps, sandbox: SandboxRow, trip: Trip): Promise<boolean> {
  deps.logger.warn(
    {
      runId: sandbox.runId,
      sandboxId: sandbox.id,
      sliceId: sandbox.sliceId,
      generation: sandbox.generation,
      job: sandbox.job,
      check: trip.check,
      cause: trip.cause,
    },
    'a sandbox tripped the watchdog',
  );
  return withTx(deps.db, async (tx) => {
    if (!(await claim(tx, sandbox))) return false;
    // A demo sandbox has one step, its demo (40 minutes, R13): a trip fails that attempt.
    alertTrip(deps, sandbox, trip.check, trip.cause, sandbox.job === 'demo' ? 'demo' : undefined);
    if (sandbox.job === 'main') {
      const r = await recoverRun(tx, deps, sandbox.runId, trip.reason, sandbox.generation, trip.cause);
      return r.recovered || r.failed;
    }
    return (await replaceSandbox(tx, deps, sandbox.id, trip.reason, trip.check)) !== 'none';
  });
}

function alertTrip(
  deps: Deps,
  sandbox: Pick<SandboxRow, 'runId' | 'id' | 'job'>,
  check: OpsAlertCheck,
  cause: string,
  step?: string,
): void {
  opsAlert(deps.logger, {
    runId: sandbox.runId,
    sandboxId: sandbox.id,
    job: sandbox.job,
    ...(step ? { step } : {}),
    check,
    kind: 'ours',
    cause,
  });
}

/* ---------------- Steps ---------------- */

type RunRow = typeof runs.$inferSelect;

/** The run's step against its limit (R5). */
export async function checkSteps(deps: Deps): Promise<void> {
  const now = deps.clock.now();
  const rows = await deps.db
    .select()
    .from(runs)
    .where(inArray(runs.status, [...ACTIVE_RUN_STATUSES]));
  for (const run of rows) {
    try {
      await checkStep(deps, run, now);
    } catch (err) {
      deps.logger.error({ err, runId: run.id }, 'checking a run step failed');
    }
  }
}

/** Whether every publish the run still has to do is `retrying` (and there is at least one). */
async function onlyRetrying(tx: Tx, runId: string): Promise<boolean> {
  const rows = await tx
    .select({ state: sliceRepos.publishState })
    .from(sliceRepos)
    .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
    .where(and(eq(slices.runId, runId), isNotNull(sliceRepos.bundleKey)));
  const left = rows.filter((r) => r.state === 'pending' || r.state === 'retrying');
  return left.length > 0 && left.every((r) => r.state === 'retrying');
}

async function checkStep(deps: Deps, run: RunRow, now: Date): Promise<void> {
  const since = run.stepStartedAt ?? run.updatedAt;
  const inStep = now.getTime() - since.getTime();
  // Waiting for the AI provider (up to 6 h) isn't slow work: setting up, planning and the build's
  // progress rule wait with it. When the wait ends `step_started_at` moves on by it (`ai-wait.ts`).
  const aiWait =
    run.waitingForAiSince !== null &&
    (run.status === 'setting_up' || run.status === 'planning' || run.status === 'running');
  if (aiWait) return;
  // A sandbox of the run waiting for a free slot (R5) isn't slow work: the step's limit waits with
  // it, and the grant moves `step_started_at` on by the wait (`admission.ts`). `running` with a
  // sandbox still building is checked as usual: only the waiting part is exempt.
  if (
    (run.status === 'setting_up' || run.status === 'planning' || run.status === 'recovering') &&
    (await hasPendingRequest(deps.db, run.id))
  )
    return;
  switch (run.status) {
    case 'signing_in':
      await remindSignIn(deps, run, now);
      return;
    case 'setting_up':
      if (inStep > STEP_LIMITS_MS.setting_up)
        await tripRunStep(deps, run, 'step_deadline', 'Setting up took more than 60 minutes.');
      return;
    case 'planning':
      // Time with an open question isn't planning: the run is `waiting_for_you` then.
      if (inStep > STEP_LIMITS_MS.planning)
        await tripRunStep(deps, run, 'step_deadline', 'Planning took more than 45 minutes.');
      return;
    case 'recovering':
      if (inStep > STEP_LIMITS_MS.recovering)
        await tripRunStep(deps, run, 'step_deadline', 'Recovering took more than 20 minutes.');
      return;
    case 'opening_prs':
      if (inStep > STEP_LIMITS_MS.opening_prs) {
        const cause = 'Opening the pull requests took more than 6 hours.';
        await withTx(deps.db, async (tx) => {
          if (!(await stillIn(tx, run, 'opening_prs'))) return;
          // GitHub is having trouble: `publish_slice` retries for 6 h from the first failure and
          // gives up (with its own alert) itself.
          if (await onlyRetrying(tx, run.id)) return;
          opsAlert(deps.logger, {
            runId: run.id,
            step: 'opening_prs',
            check: 'opening_prs_deadline',
            kind: 'ours',
            cause,
          });
          // The same rule as a publish that gave up: `failed`, or `partial` with a PR; refunded.
          await endPublishGaveUp(tx, deps, run.id, cause);
        });
      }
      return;
    case 'running': {
      const last = await lastProgressAt(deps, run, since);
      if (now.getTime() - last.getTime() > STEP_LIMITS_MS.no_progress)
        await tripRunStep(
          deps,
          run,
          'no_progress',
          'No task, check, merge or slice event for 20 minutes.',
        );
      return;
    }
    default:
      return;
  }
}

/** The newest task or slice change of the run (or the start of the step). */
async function lastProgressAt(deps: Deps, run: RunRow, since: Date): Promise<Date> {
  const [t] = await deps.db
    .select({ at: sql<Date | string | null>`max(${tasks.updatedAt})` })
    .from(tasks)
    .where(eq(tasks.runId, run.id));
  const [s] = await deps.db
    .select({ at: sql<Date | string | null>`max(${slices.updatedAt})` })
    .from(slices)
    .where(eq(slices.runId, run.id));
  const times = [since, t?.at, s?.at]
    .filter((d): d is Date | string => d != null)
    .map((d) => new Date(d).getTime());
  return new Date(Math.max(...times));
}

/**
 * The run's step ran out: the sandbox that carries it is replaced. A sliced `running` run
 * replaces the slice sandboxes that are building; any other step replaces the main sandbox.
 */
async function tripRunStep(
  deps: Deps,
  run: RunRow,
  check: OpsAlertCheck,
  cause: string,
): Promise<void> {
  const targets = await carriers(deps, run);
  if (targets.length === 0) {
    // Its sandboxes wait for a free slot (R5): waiting isn't slow work.
    if (await hasPendingRequest(deps.db, run.id)) return;
    deps.logger.info(
      { runId: run.id, check, status: run.status, cause },
      'run step limit passed, nothing to replace',
    );
    // Nothing alive to replace: a recovery that never came up ends the run as ours.
    if (run.status === 'recovering') await failRecovery(deps, run, check, cause);
    return;
  }
  let acted = false;
  for (const sandbox of targets) {
    const done = await withTx(deps.db, async (tx) => {
      if (!(await claim(tx, sandbox))) return false;
      // One alert for the run's trip, written before the first replacement.
      if (!acted) alertTrip(deps, sandbox, check, cause, run.status);
      if (sandbox.job === 'main') {
        const r = await recoverRun(tx, deps, run.id, 'sandbox_unresponsive', sandbox.generation, cause);
        return r.recovered || r.failed;
      }
      return (await replaceSandbox(tx, deps, sandbox.id, 'sandbox_unresponsive')) !== 'none';
    });
    acted ||= done;
  }
  if (!acted && run.status === 'recovering') await failRecovery(deps, run, check, cause);
}

/** The sandboxes whose work the run's step is waiting for. */
async function carriers(deps: Deps, run: RunRow): Promise<SandboxRow[]> {
  const live = await deps.db
    .select()
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, run.id),
        inArray(sandboxes.status, [...LIVE]),
        isNull(sandboxes.destroyedAt),
      ),
    )
    .orderBy(desc(sandboxes.generation));
  if (run.status === 'running' && buildsInSliceSandboxes(run)) {
    const building = live.filter((s) => s.job === 'slice');
    if (building.length > 0) return building;
    // A relay run's main sandbox only relays the login: the relay probes watch it (`checkRelays`).
    if (usesLoginRelay(run)) return [];
  }
  const main = live.find((s) => s.job === 'main');
  // A Codex subscription run's main sandbox recording a demo has the demo's own 40-minute
  // deadline (`step_deadline_at`), not the build's no-progress rule.
  if (main && run.status === 'running' && buildsInMainSandbox(run)) {
    const [demo] = await deps.db
      .select({ id: runnerCommands.id })
      .from(runnerCommands)
      .where(
        and(
          eq(runnerCommands.sandboxId, main.id),
          eq(runnerCommands.type, 'record_demo'),
          isNull(runnerCommands.finishedAt),
        ),
      )
      .limit(1);
    if (demo) return [];
  }
  return main ? [main] : [];
}

/** Locks the run and says whether it still is in `status` and in the same step. */
async function stillIn(tx: Tx, run: RunRow, status: RunRow['status']): Promise<boolean> {
  const [row] = await tx
    .select({ status: runs.status, at: runs.stepStartedAt })
    .from(runs)
    .where(eq(runs.id, run.id))
    .for('update');
  return row?.status === status && row.at?.getTime() === run.stepStartedAt?.getTime();
}

async function failRecovery(
  deps: Deps,
  run: RunRow,
  check: OpsAlertCheck,
  cause: string,
): Promise<void> {
  await withTx(deps.db, async (tx) => {
    if (!(await stillIn(tx, run, 'recovering'))) return;
    opsAlert(deps.logger, { runId: run.id, step: run.status, check, kind: 'ours', cause });
    await endRun(tx, deps, run.id, {
      status: 'failed',
      endReason: 'internal_error',
      detailContext: { cause: RECOVERY_FAILED_DETAIL },
      patch: { endKind: 'ours', endCause: cause },
    });
  });
}

/** One reminder, 15 minutes before the sign-in window closes (it is 30 minutes long). */
async function remindSignIn(deps: Deps, run: RunRow, now: Date): Promise<void> {
  if (!run.signInExpiresAt) return;
  const remindAt = run.signInExpiresAt.getTime() - STEP_LIMITS_MS.sign_in_reminder;
  if (now.getTime() < remindAt || now.getTime() >= run.signInExpiresAt.getTime()) return;
  const sent = await withTx(deps.db, (tx) =>
    notify(tx, deps, {
      userId: run.userId,
      kind: 'sign_in_needed',
      runId: run.id,
      dedupeKey: `sign_in_reminder:${run.id}:${run.signInExpiresAt!.getTime()}`,
      text: `${run.title}: sign in within 15 minutes, or the run is cancelled and you aren't charged.`,
      href: `/runs/${toApiId('run', run.id)}`,
    }),
  );
  if (sent)
    deps.logger.info(
      { runId: run.id, signInExpiresAt: run.signInExpiresAt.toISOString() },
      'sign-in reminder sent',
    );
}

/* ---------------- relay ---------------- */

/** Failed probes in a row that mean the main sandbox (and the login relay it holds) is lost. */
export const RELAY_MAX_FAILURES = 2;
export const RELAY_PROBE_TIMEOUT_MS = 10_000;
const RELAY_STATUSES = ['running', 'waiting_for_you', 'opening_prs'] as const;

/**
 * The login relay (R6): each Claude subscription run past planning with a live slice or demo
 * sandbox gets one test call through its tunnel per watchdog round. A failure is counted in
 * `runs.relay_failures` (a success resets it); the second in a row writes one `relay_down` alert
 * and replaces the main sandbox (`recoverRun`, which pauses the slice sandboxes). The new main
 * sandbox's hello moves the run `recovering → signing_in`, and the slices resume once it signed in.
 * With no main sandbox left to replace, a new one starts only for the relay (`restartLoginRelay`).
 */
export async function checkRelays(deps: Deps): Promise<void> {
  const rows = await deps.db
    .select({ run: runs })
    .from(runs)
    .where(
      and(
        eq(runs.provider, 'claude'),
        eq(runs.accessMode, 'subscription'),
        inArray(runs.status, [...RELAY_STATUSES]),
        sql`exists (select 1 from ${sandboxes} s where s.run_id = ${runs.id} and s.job in ('slice','demo') and s.status in ('creating','running') and s.destroyed_at is null)`,
      ),
    );
  for (const { run } of rows) {
    try {
      await checkRelay(deps, run);
    } catch (err) {
      deps.logger.error({ err, runId: run.id }, 'checking a login relay failed');
    }
  }
}

async function checkRelay(deps: Deps, run: RunRow): Promise<void> {
  if (!usesLoginRelay(run)) return;
  // No provider or network call holds a lock: the probe comes first.
  const ok = await probeRelay(deps, run.id, RELAY_PROBE_TIMEOUT_MS);
  if (ok) {
    if (run.relayFailures !== 0)
      await deps.db.update(runs).set({ relayFailures: 0 }).where(eq(runs.id, run.id));
    return;
  }
  // In the boot grace the runner may not have reconnected its tunnel yet: no failure is counted.
  if (inBootGrace(deps)) {
    deps.logger.info({ runId: run.id }, 'the login relay did not answer (boot grace, not counted)');
    return;
  }
  const [counted] = await deps.db
    .update(runs)
    .set({ relayFailures: sql`${runs.relayFailures} + 1` })
    .where(eq(runs.id, run.id))
    .returning({ failures: runs.relayFailures });
  const failures = counted?.failures ?? 0;
  deps.logger.warn({ runId: run.id, failures }, 'the login relay did not answer');
  if (failures < RELAY_MAX_FAILURES) return;
  const [main] = await deps.db
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, run.id), eq(sandboxes.job, 'main')))
    .orderBy(desc(sandboxes.generation))
    .limit(1);
  await withTx(deps.db, async (tx) => {
    await tx.update(runs).set({ relayFailures: 0 }).where(eq(runs.id, run.id));
    // No main sandbox left to replace (it went with a GitHub hold): start one for the relay.
    if (!main || main.destroyedAt || !['creating', 'running', 'paused'].includes(main.status)) {
      if (run.status !== 'running' && run.status !== 'opening_prs') return;
      opsAlert(deps.logger, {
        runId: run.id,
        sandboxId: main?.id ?? null,
        job: 'main',
        step: run.status,
        check: 'relay_down',
        kind: 'ours',
        cause: 'The login relay did not answer twice and its main sandbox is gone.',
      });
      await restartLoginRelay(tx, deps, run.id, run.status);
      return;
    }
    if (!(await claim(tx, main))) return;
    opsAlert(deps.logger, {
      runId: run.id,
      sandboxId: main.id,
      job: 'main',
      step: run.status,
      check: 'relay_down',
      kind: 'ours',
      cause: 'The login relay did not answer twice.',
    });
    await recoverRun(
      tx,
      deps,
      run.id,
      'sandbox_unresponsive',
      main.generation,
      'The login relay did not answer twice.',
    );
  });
}

/* ---------------- no_worker ---------------- */

/**
 * An active run with no live sandbox and no pending job is ours (`no_worker`): alert once, then
 * create a replacement from the latest checkpoint (the main sandbox before planning is over, else
 * the unfinished slices). Exempt: `waiting_for_github` (not active), `waiting_for_you` while
 * its sandboxes are paused (a paused sandbox is live), and a run whose newest main sandbox was
 * cold-paused (R4) while it waits on the user.
 */
export async function checkNoWorker(deps: Deps): Promise<void> {
  // In the boot grace jobs and sandboxes may not have caught up with the server yet.
  if (inBootGrace(deps)) return;
  const rows = await deps.db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        sql`not exists (select 1 from ${sandboxes} s where s.run_id = ${runs.id} and s.status in ('creating','running','paused') and s.destroyed_at is null)`,
        sql`not exists (select 1 from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where j.payload->>'runId' = ${runs.id}::text and ${liveWorkJob(deps.clock.now())})`,
        // A sandbox waiting for a free slot (R5) is as good as a queued job.
        sql`not exists (select 1 from ${sandboxRequests} q where q.run_id = ${runs.id} and ${pendingRequest})`,
      ),
    );
  for (const { id } of rows) {
    try {
      await recoverNoWorker(deps, id);
    } catch (err) {
      deps.logger.error({ err, runId: id }, 'no_worker recovery failed');
    }
  }
}

async function recoverNoWorker(deps: Deps, runId: string): Promise<void> {
  const [last] = await deps.db
    .select()
    .from(sandboxes)
    .where(eq(sandboxes.runId, runId))
    .orderBy(desc(sandboxes.createdAt))
    .limit(1);
  const cause = 'The run has no live sandbox and no pending job.';
  await withTx(deps.db, async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
    if (!run || !(ACTIVE_RUN_STATUSES as readonly string[]).includes(run.status)) return;
    // Someone may have queued a replacement since the check.
    if (!(await noWorkerNow(tx, runId, deps.clock.now()))) return;
    // Its main sandbox was cold-paused while it waits on the user (R4): not lost. It starts again
    // once the answer is in (`resume_sandbox`); an answer that raced the cold pause queues it here.
    const [main] = await tx
      .select()
      .from(sandboxes)
      .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')))
      .orderBy(desc(sandboxes.generation))
      .limit(1);
    if (main && isColdPaused(main)) {
      if (!(await hasOpenQuestion(tx, runId)))
        await deps.jobs.add(tx, 'resume_sandbox', { runId }, { jobKey: `resume_sandbox:${runId}` });
      return;
    }
    opsAlert(deps.logger, {
      runId,
      sandboxId: last?.id ?? null,
      job: last?.job ?? null,
      step: run.status,
      check: 'no_worker',
      kind: 'ours',
      cause,
    });
    if (run.status === 'running' && buildsInSliceSandboxes(run)) {
      const unfinished = await tx
        .select()
        .from(slices)
        .where(
          and(
            eq(slices.runId, runId),
            inArray(slices.state, ['pending', 'running', 'testing', 'recovering']),
          ),
        );
      for (const slice of unfinished) {
        const [latest] = await tx
          .select()
          .from(sandboxes)
          .where(and(eq(sandboxes.sliceId, slice.id), eq(sandboxes.job, 'slice')))
          .orderBy(desc(sandboxes.generation))
          .limit(1);
        if (latest) await replaceSandbox(tx, deps, latest.id, 'no_worker');
      }
      // Slices that never got a sandbox start as usual.
      await scheduleSlices(tx, deps, runId);
      // Nothing left to build and nobody working: the run's end follows.
      await settleSlicedRun(tx, deps, runId);
      return;
    }
    await recoverRun(tx, deps, runId, 'no_worker', undefined, cause);
  });
}

async function noWorkerNow(tx: Tx, runId: string, now: Date): Promise<boolean> {
  const { rows } = await tx.execute<{ n: string }>(sql`
    select (select count(*) from ${sandboxes} s where s.run_id = ${runId} and s.status in ('creating','running','paused') and s.destroyed_at is null)
         + (select count(*) from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where j.payload->>'runId' = ${runId}::text and ${liveWorkJob(now)})
         + (select count(*) from ${sandboxRequests} q where q.run_id = ${runId} and ${pendingRequest}) as n`);
  return Number(rows[0]?.n ?? 0) === 0;
}

/* ---------------- slice_no_worker ---------------- */

/** Slice states that still build in a slice sandbox. */
const SLICE_BUILDING = ['running', 'testing', 'recovering'] as const;

/**
 * Whether a live work job (`liveWorkJob`) is queued for the slice, or a sandbox request for it
 * waits for a free slot (R5), as SQL.
 */
const workJobFor = (runId: unknown, sliceId: unknown, now: Date) =>
  sql`(exists (select 1 from graphile_worker._private_jobs j join graphile_worker._private_tasks t on t.id = j.task_id where j.payload->>'runId' = ${runId}::text and j.payload->>'sliceId' = ${sliceId}::text and ${liveWorkJob(now)}) or exists (select 1 from ${sandboxRequests} q where q.run_id = ${runId}::uuid and q.slice_id = ${sliceId}::uuid and ${pendingRequest}))`;

/**
 * A building slice whose newest slice sandbox is gone (destroyed, lost or stopped) with no job
 * queued for it is ours (`slice_no_worker`): after a grace (a normal hand-over leaves it without
 * one for a moment) it writes one alert and is replaced from its checkpoint (`replaceSandbox`,
 * `no_worker`). `checkNoWorker` covers only a run with no live sandbox at all; a relay run keeps
 * its main sandbox alive, so a lost slice sandbox needs this check. A slice with no sandbox row
 * yet is `scheduleSlices`'s, and a cold-paused one (`isColdPaused`) waits for its restart.
 */
export async function checkSliceNoWorker(deps: Deps): Promise<void> {
  const now = deps.clock.now();
  if (inBootGrace(deps, now)) return;
  const before = new Date(now.getTime() - deps.config.SLICE_NO_WORKER_GRACE_SECONDS * 1000);
  const { rows } = await deps.db.execute<{ slice_id: string; run_id: string }>(sql`
    select sl.id as slice_id, sl.run_id
    from ${slices} sl
    join ${runs} r on r.id = sl.run_id
    join lateral (
      select s.status, s.destroyed_at, s.destroy_reason, s.updated_at
      from ${sandboxes} s
      where s.slice_id = sl.id and s.job = 'slice'
      order by s.generation desc
      limit 1
    ) newest on true
    where r.status = 'running'
      and sl.state in (${sql.join(SLICE_BUILDING.map((st) => sql`${st}`), sql`, `)})
      and sl.github_held_at is null
      and (newest.status not in ('creating', 'running', 'paused') or newest.destroyed_at is not null)
      and not (newest.status = 'destroyed' and newest.destroy_reason is not distinct from 'cold_pause')
      and coalesce(newest.destroyed_at, newest.updated_at) < ${before.toISOString()}::timestamptz
      and not ${workJobFor(sql`r.id`, sql`sl.id`, now)}`);
  for (const { slice_id: sliceId, run_id: runId } of rows) {
    try {
      await recoverSliceNoWorker(deps, runId, sliceId, before);
    } catch (err) {
      deps.logger.error({ err, runId, sliceId }, 'slice_no_worker recovery failed');
    }
  }
}

async function recoverSliceNoWorker(
  deps: Deps,
  runId: string,
  sliceId: string,
  before: Date,
): Promise<void> {
  await withTx(deps.db, async (tx) => {
    const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
    if (!run || run.status !== 'running' || !buildsInSliceSandboxes(run)) return;
    const [slice] = await tx.select().from(slices).where(eq(slices.id, sliceId)).for('update');
    if (
      !slice ||
      slice.githubHeldAt ||
      !(SLICE_BUILDING as readonly string[]).includes(slice.state)
    )
      return;
    const [newest] = await tx
      .select()
      .from(sandboxes)
      .where(and(eq(sandboxes.sliceId, sliceId), eq(sandboxes.job, 'slice')))
      .orderBy(desc(sandboxes.generation))
      .limit(1);
    if (!newest) return;
    const live =
      (LIVE_OR_PAUSED as readonly string[]).includes(newest.status) && !newest.destroyedAt;
    if (live) return;
    // Cold-paused on purpose (R4): it starts again once the login relay is back.
    if (isColdPaused(newest)) return;
    if ((newest.destroyedAt ?? newest.updatedAt).getTime() >= before.getTime()) return;
    const { rows } = await tx.execute<{ queued: boolean }>(
      sql`select ${workJobFor(runId, sliceId, deps.clock.now())} as queued`,
    );
    if (rows[0]?.queued) return;

    opsAlert(deps.logger, {
      runId,
      sandboxId: newest.id,
      job: 'slice',
      step: 'running',
      check: 'slice_no_worker',
      kind: 'ours',
      cause: `Slice ${slice.seq} has no live sandbox and no pending job.`,
    });
    deps.logger.warn(
      {
        runId,
        sliceSeq: slice.seq,
        sliceId,
        sandboxId: newest.id,
        generation: newest.generation,
        sandboxStatus: newest.status,
        destroyReason: newest.destroyReason,
      },
      'slice lost its sandbox',
    );
    const result = await replaceSandbox(tx, deps, newest.id, 'no_worker', 'slice_no_worker');
    deps.logger.info(
      { runId, sliceSeq: slice.seq, sandboxId: newest.id, generation: newest.generation, result },
      'slice_no_worker: replace result',
    );
  });
}

/* ---------------- long tasks ---------------- */

const TASK_IN_PROGRESS = ['running', 'validating', 'merging'] as const;

/**
 * A task in progress for longer than `TASK_WARN_AFTER_MINUTES` writes one `task_long_running`
 * warning per attempt (`tasks.long_warned_at`, cleared with `started_at` by a retry). It stops
 * nothing: the operator wants to know, not to end the work.
 */
export async function warnLongTasks(deps: Deps): Promise<void> {
  const now = deps.clock.now();
  const limitMin = deps.config.TASK_WARN_AFTER_MINUTES;
  const before = new Date(now.getTime() - limitMin * MIN);
  const rows = await deps.db
    .select({ task: tasks, sliceSeq: slices.seq })
    .from(tasks)
    .innerJoin(runs, eq(runs.id, tasks.runId))
    .leftJoin(slices, eq(slices.id, tasks.sliceId))
    .where(
      and(
        inArray(runs.status, [...ACTIVE_RUN_STATUSES]),
        inArray(tasks.state, [...TASK_IN_PROGRESS]),
        isNotNull(tasks.startedAt),
        lt(tasks.startedAt, before),
        isNull(tasks.longWarnedAt),
      ),
    );
  for (const { task, sliceSeq } of rows) {
    try {
      const marked = await deps.db
        .update(tasks)
        .set({ longWarnedAt: now })
        .where(and(eq(tasks.id, task.id), isNull(tasks.longWarnedAt)))
        .returning({ id: tasks.id });
      if (marked.length === 0) continue;
      deps.logger.warn(
        {
          event: 'task_long_running',
          runId: task.runId,
          taskId: task.id,
          taskSeq: task.seq,
          sliceSeq: sliceSeq ?? null,
          state: task.state,
          step: task.step,
          attempt: task.attempt,
          startedAt: task.startedAt!.toISOString(),
          minutes: Math.floor((now.getTime() - task.startedAt!.getTime()) / MIN),
        },
        `task running for more than ${limitMin} minutes`,
      );
    } catch (err) {
      deps.logger.error({ err, runId: task.runId, taskId: task.id }, 'long task warning failed');
    }
  }
}

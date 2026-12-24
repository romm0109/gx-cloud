import {
  ACTIVE_RUN_STATUSES,
  runnerCommands,
  runs,
  sandboxes,
  withTx,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { JobHandler } from '../../worker/jobs.js';
import { appendRunEvent } from '../events/service.js';
import { hasOpenQuestion, leaveWaitingForYou } from '../questions/service.js';
import { sendCommand } from '../runs/commands.js';
import { countAgain, syncRunAiWait } from '../runs/ai-wait.js';
import { destroyAtProvider } from './jobs.js';
import type { RunRow, SandboxRow } from './service.js';
import { queueGrant, requestSandbox } from './admission.js';

/**
 * `pause_sandbox` and `resume_sandbox` (architecture 5.6). Both check the state first and
 * are safe to run twice. The provider is called inside the job, never in an API request, and
 * the new state is written only after the call succeeded: a failed call throws, and
 * Graphile Worker retries the job.
 *
 * The dead sandbox check compares `sandboxes.last_seen_at` only for sandboxes in `running`:
 * a paused sandbox is frozen and doesn't report, and isn't dead.
 *
 * A provider that can't pause (`capabilities.pause === 'none'`, OpenShift, R4) is never asked to
 * `pause` or `resume`. A run waiting on the user keeps its main sandbox running, whatever its
 * access mode (subscription or API key): the answer reaches that same sandbox, and compute stops
 * all the same. Only slice and demo sandboxes paused while the login relay is down are
 * cold-paused instead. A cold pause marks the row `destroyed` / `cold_pause` under the locks,
 * then destroys the sandbox at the provider outside them; the next generation starts from the
 * slice's checkpoint when the relay is back. A main sandbox cold-paused by an older server (its
 * row is the newest `destroyed` / `cold_pause` main row) is still started again from the run's
 * checkpoint once the answer is in; its runner asks its open questions again with the same ids,
 * and `question_opened` sends it their answers (`reaskedByNewSandbox`).
 */

export interface PauseJobPayload {
  runId: string;
  /**
   * A slice or demo sandbox of a Claude subscription run, paused while its login relay is down
   * (R6). Absent: the run's newest main sandbox, paused while the run waits on the user.
   */
  sandboxId?: string;
  /**
   * The slice sandbox's pause checkpoint is saved (`checkpoint_saved` with `reason: 'pause'`):
   * on a provider that can't pause, it is cold-paused now.
   */
  checkpointSaved?: boolean;
}

/** Whether the provider can't pause (R4): no `pause`/`resume` call, cold pauses instead. */
const cannotPause = (deps: Pick<Deps, 'sandboxes'>) =>
  deps.sandboxes.capabilities.pause === 'none';

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);

/** Locks the run, then its newest sandbox (lock order run → sandbox → questions). */
async function lockBoth(
  tx: Tx,
  runId: string,
): Promise<{ run?: RunRow; sandbox?: SandboxRow }> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  const [sandbox] = await tx
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')))
    .orderBy(desc(sandboxes.generation))
    .limit(1)
    .for('update');
  return { run, sandbox };
}

/** Whether the run still waits on the user with compute stopped. */
async function stillWaiting(tx: Tx, run: RunRow): Promise<boolean> {
  if (!ACTIVE.has(run.status) || run.computeCountingSince !== null)
    return false;
  return (
    run.status === 'waiting_for_you' || (await hasOpenQuestion(tx, run.id))
  );
}

/**
 * Pauses the sandbox after the runner saved its pause checkpoint. Skips when the run moved on
 * meanwhile (an answer came, compute counts again, or the run ended). The provider call holds
 * the row locks, so an answer waits for it and then queues `resume_sandbox`.
 */
export const pauseSandbox: JobHandler<PauseJobPayload> = async (
  { runId, sandboxId, checkpointSaved },
  deps,
) => {
  if (sandboxId)
    return pauseSliceSandbox(runId, sandboxId, deps, checkpointSaved === true);
  await withTx(deps.db, async (tx) => {
    const { run, sandbox } = await lockBoth(tx, runId);
    if (!run || !sandbox || !sandbox.providerSandboxId) return;
    const waiting = sandbox.status === 'running' && (await stillWaiting(tx, run));
    if (waiting && cannotPause(deps)) {
      // Never paused or destroyed, whatever the access mode: the answer reaches this same
      // sandbox (and a subscription run's login lives there). Compute already stopped with the
      // wait (`idle`); the pause checkpoint it saved is only a backup.
      deps.logger.info(
        { runId, generation: sandbox.generation, run: run.status },
        'main sandbox kept running while the run waits (the provider cannot pause)',
      );
      return;
    }
    if (!waiting) {
      deps.logger.info(
        { runId, sandbox: sandbox.status, run: run.status },
        'pause_sandbox: nothing to pause',
      );
      if (run.status === 'running' && !(await hasOpenQuestion(tx, run.id))) {
        // The answer came before the pause: the runner works again, so compute counts.
        await countAgain(tx, runId, run.status, deps.clock.now());
      }
      return;
    }
    await deps.sandboxes.pause(sandbox.providerSandboxId);
    const now = deps.clock.now();
    await tx
      .update(sandboxes)
      .set({ status: 'paused', updatedAt: now })
      .where(eq(sandboxes.id, sandbox.id));
    await appendRunEvent(tx, {
      runId,
      type: 'sandbox.paused',
      data: { generation: sandbox.generation },
    });
    deps.logger.info(
      { runId, generation: sandbox.generation },
      'sandbox paused',
    );
    return;
  });
};

/** Resumes a paused sandbox after an answer, and compute counts again. */
export const resumeSandbox: JobHandler<PauseJobPayload> = async (
  { runId, sandboxId },
  deps,
) => {
  if (sandboxId) return resumeSliceSandbox(runId, sandboxId, deps);
  await withTx(deps.db, async (tx) => {
    const { run, sandbox } = await lockBoth(tx, runId);
    if (run && sandbox && isColdPaused(sandbox)) {
      // A cold-paused main sandbox (R4) starts again once every question it asked is answered.
      if (!ACTIVE.has(run.status) || (await hasOpenQuestion(tx, runId))) return;
      if (!(await queueColdRestart(tx, deps, sandbox))) return;
      const now = deps.clock.now();
      if (run.status === 'running') await countAgain(tx, runId, run.status, now);
      else await leaveWaitingForYou(tx, deps, runId, now);
      return;
    }
    if (run && cannotPause(deps)) {
      // The sandbox was never paused: only compute, once the answer is in.
      if (!ACTIVE.has(run.status) || (await hasOpenQuestion(tx, runId))) return;
      const now = deps.clock.now();
      if (run.status === 'running') await countAgain(tx, runId, run.status, now);
      else await leaveWaitingForYou(tx, deps, runId, now);
      return;
    }
    if (
      !run ||
      !sandbox ||
      !sandbox.providerSandboxId ||
      sandbox.status !== 'paused'
    )
      return;
    await deps.sandboxes.resume(sandbox.providerSandboxId);
    const now = deps.clock.now();
    await tx
      .update(sandboxes)
      .set({ status: 'running', lastSeenAt: now, updatedAt: now })
      .where(eq(sandboxes.id, sandbox.id));
    await appendRunEvent(tx, {
      runId,
      type: 'sandbox.resumed',
      data: { generation: sandbox.generation },
    });
    // Compute counts only while the run is `running` (`moveRun` starts and stops it).
    if (run.status === 'running') await countAgain(tx, runId, run.status, now);
    // Every task was blocked on the user (R8): the answer is in, so the run works again.
    else await leaveWaitingForYou(tx, deps, runId, now);
    deps.logger.info(
      { runId, generation: sandbox.generation },
      'sandbox resumed',
    );
  });
};

/* ---------------- Slice sandboxes while the login relay is down (R6) ---------------- */

/** While a relay run is in these, its main sandbox (and so its login relay) is being replaced. */
const RELAY_DOWN = new Set<string>(['recovering', 'signing_in']);
const LIVE_SLICE = ['creating', 'running'] as const;

type PauseDeps = Pick<Deps, 'db' | 'sandboxes' | 'clock' | 'logger' | 'jobs' | 'config'>;

/**
 * Queues `pause_sandbox` for each live slice and demo sandbox of the run: its login relay is
 * gone (the main sandbox was lost), so their agents can't reach Claude until a new main sandbox
 * signed in and opened its tunnel. The jobs re-check the run before pausing.
 */
export async function pauseSliceSandboxes(
  tx: Tx,
  deps: Pick<Deps, 'jobs'>,
  runId: string,
): Promise<number> {
  const rows = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        inArray(sandboxes.job, ['slice', 'demo']),
        inArray(sandboxes.status, [...LIVE_SLICE]),
        isNull(sandboxes.destroyedAt),
      ),
    );
  for (const r of rows)
    await deps.jobs.add(
      tx,
      'pause_sandbox',
      { runId, sandboxId: r.id },
      { jobKey: `pause_sandbox:${r.id}` },
    );
  return rows.length;
}

/**
 * Queues `resume_sandbox` for each paused slice and demo sandbox of the run, once its login relay
 * is back (a new tunnel, or `signed_in` after a recovery). Nothing while the run still recovers
 * or signs in.
 */
export async function resumeSliceSandboxes(
  tx: Tx,
  deps: Pick<Deps, 'jobs'>,
  runId: string,
): Promise<number> {
  const [run] = await tx
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run || !ACTIVE.has(run.status) || RELAY_DOWN.has(run.status)) return 0;
  const rows = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        inArray(sandboxes.job, ['slice', 'demo']),
        or(
          and(eq(sandboxes.status, 'paused'), isNull(sandboxes.destroyedAt)),
          // Cold-paused: the newest of its slice and job, destroyed on purpose.
          and(coldPaused, sql`not ${newerOfKind}`),
        ),
      ),
    );
  for (const r of rows)
    await deps.jobs.add(
      tx,
      'resume_sandbox',
      { runId, sandboxId: r.id },
      { jobKey: `resume_sandbox:${r.id}` },
    );
  return rows.length;
}

/** A sandbox row destroyed by a cold pause (`coldPause`). */
const coldPaused = and(
  eq(sandboxes.status, 'destroyed'),
  eq(sandboxes.destroyReason, 'cold_pause'),
);
/** A newer generation of the row's (run, job, slice) exists. */
const newerOfKind = sql`exists (select 1 from ${sandboxes} s2 where s2.run_id = ${sandboxes.runId} and s2.job = ${sandboxes.job} and s2.slice_id is not distinct from ${sandboxes.sliceId} and s2.generation > ${sandboxes.generation})`;

/**
 * Whether the sandbox was cold-paused. When it is the newest of its (run, job, slice), that is
 * the marker that it needs a restart once its run's login relay is back, and nothing treats it
 * as lost meanwhile.
 */
export function isColdPaused(
  sandbox: Pick<SandboxRow, 'status' | 'destroyReason'>,
): boolean {
  return sandbox.status === 'destroyed' && sandbox.destroyReason === 'cold_pause';
}

async function sliceAndRun(deps: PauseDeps, runId: string, sandboxId: string) {
  const [sandbox] = await deps.db
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.runId, runId)));
  const [run] = await deps.db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));
  return { sandbox, run };
}

/**
 * Pauses one slice or demo sandbox while its run's relay is down. The provider is called outside
 * any transaction; if the run came back meanwhile, the sandbox is resumed at once.
 */
async function pauseSliceSandbox(
  runId: string,
  sandboxId: string,
  deps: PauseDeps,
  checkpointSaved: boolean,
): Promise<void> {
  const { sandbox, run } = await sliceAndRun(deps, runId, sandboxId);
  if (
    !sandbox ||
    !run ||
    !sandbox.providerSandboxId ||
    sandbox.destroyedAt ||
    sandbox.status !== 'running' ||
    !RELAY_DOWN.has(run.status)
  ) {
    deps.logger.info(
      { runId, sandboxId, sandbox: sandbox?.status, run: run?.status },
      'pause_sandbox: nothing to pause',
    );
    return;
  }
  if (cannotPause(deps)) {
    // A slice sandbox saves its pause checkpoint first; its `checkpoint_saved` queues this job
    // again with `checkpointSaved`. A demo sandbox restores nothing (it starts its demo over), and
    // its checkpoint would land on the run's key: it is cold-paused at once.
    if (sandbox.job === 'slice' && !checkpointSaved) {
      await withTx(deps.db, (tx) => askForPauseCheckpoint(tx, runId, sandboxId));
      deps.logger.info(
        { runId, sandboxId, job: sandbox.job },
        'slice sandbox asked for its pause checkpoint before a cold pause',
      );
      return;
    }
    await coldPause(deps, runId, sandboxId);
    return;
  }
  await deps.sandboxes.pause(sandbox.providerSandboxId);
  const stillDown = await withTx(deps.db, async (tx) => {
    // Lock order: run → sandbox (the event below needs the run after the sandbox's update).
    const [r] = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .for('update');
    if (!r || !RELAY_DOWN.has(r.status)) return false;
    const now = deps.clock.now();
    const [paused] = await tx
      .update(sandboxes)
      .set({ status: 'paused', updatedAt: now })
      .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.status, 'running')))
      .returning({ id: sandboxes.id });
    if (paused)
      await appendRunEvent(tx, {
        runId,
        type: 'sandbox.paused',
        data: { generation: sandbox.generation, job: sandbox.job },
      });
    return true;
  });
  if (!stillDown) {
    // The relay came back while the provider paused it: it goes on at once.
    await deps.sandboxes.resume(sandbox.providerSandboxId);
    return;
  }
  deps.logger.info(
    { runId, sandboxId, job: sandbox.job },
    'slice sandbox paused while the login relay is down',
  );
}

/** Sends `prepare_pause` to the slice sandbox, unless one is still unacknowledged. */
async function askForPauseCheckpoint(
  tx: Tx,
  runId: string,
  sandboxId: string,
): Promise<void> {
  const [pending] = await tx
    .select({ id: runnerCommands.id })
    .from(runnerCommands)
    .where(
      and(
        eq(runnerCommands.runId, runId),
        eq(runnerCommands.sandboxId, sandboxId),
        eq(runnerCommands.type, 'prepare_pause'),
        isNull(runnerCommands.ackedAt),
      ),
    )
    .limit(1);
  if (!pending) await sendCommand(tx, runId, 'prepare_pause', {}, sandboxId);
}

/**
 * Cold-pauses a slice or demo sandbox on a provider that can't pause (R4), after its pause
 * checkpoint (a demo has none to save): under the locks, while the run's login relay is still
 * down, its row is marked `destroyed` / `cold_pause`; the provider destroys it once that is
 * committed. That newest row is the marker that the slice needs a restart
 * (`resumeSliceSandbox`). A main sandbox is never cold-paused: it keeps running while the run waits.
 */
async function coldPause(
  deps: PauseDeps,
  runId: string,
  sandboxId: string,
): Promise<void> {
  const cold = await withTx(deps.db, async (tx): Promise<SandboxRow | null> => {
    // Lock order: run → sandbox.
    const [run] = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .for('update');
    const [sandbox] = await tx
      .select()
      .from(sandboxes)
      .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.runId, runId)))
      .for('update');
    if (!sandbox || !run || sandbox.job === 'main') return null;
    if (
      sandbox.destroyedAt ||
      sandbox.status !== 'running' ||
      !sandbox.providerSandboxId ||
      !RELAY_DOWN.has(run.status)
    ) {
      deps.logger.info(
        { runId, sandboxId, sandbox: sandbox.status, run: run.status },
        'cold pause: nothing to pause',
      );
      return null;
    }
    // Marked under the locks: the relay can't come back (and miss this sandbox) meanwhile.
    await markColdPaused(tx, deps, sandbox);
    return sandbox;
  });
  if (cold) await destroyColdPaused(deps, cold);
}

/**
 * Marks a sandbox row cold-paused (`destroyed` / `cold_pause`), in the caller's transaction that
 * holds its lock and its run's. Its run token stops working at once (`lookupRunToken`), so the
 * dying runner can't report anything more. No provider call holds the locks: `destroyColdPaused`
 * destroys it once this is committed.
 */
async function markColdPaused(
  tx: Tx,
  deps: Pick<Deps, 'clock' | 'jobs'>,
  sandbox: SandboxRow,
): Promise<void> {
  const now = deps.clock.now();
  await tx
    .update(sandboxes)
    .set({
      status: 'destroyed',
      destroyedAt: now,
      destroyReason: 'cold_pause',
      updatedAt: now,
    })
    .where(eq(sandboxes.id, sandbox.id));
  // Its slot of the sandbox cap is free while it waits (R4, R5).
  await queueGrant(tx, deps);
  // A destroyed sandbox doesn't keep the run waiting for the AI provider.
  if (sandbox.waitingForAiSince) await syncRunAiWait(tx, sandbox.runId, now);
  await appendRunEvent(tx, {
    runId: sandbox.runId,
    type: 'sandbox.paused',
    data: { generation: sandbox.generation, job: sandbox.job, cold: true },
  });
}

/**
 * Destroys a cold-paused sandbox at the provider, outside any transaction. A failed call is
 * logged: the row is already `destroyed`, so the hourly `clean_orphan_sandboxes` destroys it.
 */
async function destroyColdPaused(
  deps: Pick<Deps, 'sandboxes' | 'logger'>,
  sandbox: SandboxRow,
): Promise<void> {
  const fields = {
    runId: sandbox.runId,
    sandboxId: sandbox.id,
    generation: sandbox.generation,
    job: sandbox.job,
    sliceId: sandbox.sliceId,
    providerId: sandbox.providerSandboxId,
    reason: 'cold_pause',
  };
  try {
    if (sandbox.providerSandboxId)
      await destroyAtProvider(deps, sandbox.providerSandboxId);
  } catch (err) {
    deps.logger.error(
      { ...fields, err },
      'destroying a cold-paused sandbox failed, the orphan sweep will',
    );
    return;
  }
  deps.logger.info(fields, 'sandbox destroyed');
}

/**
 * Starts a cold-paused slice or demo sandbox again once its run's relay is back: the next
 * generation of the same job and slice, restoring the slice's latest checkpoint (a demo starts
 * over). Not a recovery: `restarts` stays (`keepRestarts`), task attempts too, and the run doesn't
 * move to `recovering`. A cancelled run starts no slice or demo sandbox (`createSandbox`).
 */
async function restartColdPaused(deps: Pick<Deps, 'db' | 'jobs' | 'logger' | 'clock' | 'config'>, sandbox: SandboxRow) {
  await withTx(deps.db, async (tx) => {
    const [run] = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, sandbox.runId))
      .for('update');
    if (!run || !ACTIVE.has(run.status) || RELAY_DOWN.has(run.status)) return;
    await queueColdRestart(tx, deps, sandbox);
  });
}

/**
 * Queues the next generation of a cold-paused sandbox (same job and slice), in the caller's
 * transaction that holds its run's lock: it restores the latest checkpoint (the run's for a main
 * sandbox, its slice's for a slice sandbox). Not a recovery: `restarts` stays (`keepRestarts`),
 * task attempts too, `MAX_RECOVERIES` isn't used, and the run doesn't move to `recovering`.
 * Nothing when the run was cancelled (a slice or demo sandbox) or a newer generation exists.
 * Returns whether it queued one.
 */
async function queueColdRestart(
  tx: Tx,
  deps: Pick<Deps, 'jobs' | 'logger' | 'clock' | 'config'>,
  sandbox: SandboxRow,
): Promise<boolean> {
  const runId = sandbox.runId;
  const [run] = await tx
    .select({ cancelRequestedAt: runs.cancelRequestedAt })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run || (sandbox.job !== 'main' && run.cancelRequestedAt)) return false;
  const [newer] = await tx
    .select({ id: sandboxes.id })
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        eq(sandboxes.job, sandbox.job),
        sandbox.sliceId ? eq(sandboxes.sliceId, sandbox.sliceId) : isNull(sandboxes.sliceId),
        sql`${sandboxes.generation} > ${sandbox.generation}`,
      ),
    )
    .limit(1);
  if (newer) return false;
  const next = sandbox.generation + 1;
  // Through the queue (R5): a cold-paused sandbox gave its slot back.
  await requestSandbox(
    tx,
    deps,
    'started',
    {
      runId,
      generation: next,
      job: sandbox.job,
      sliceId: sandbox.sliceId,
      keepRestarts: true,
    },
    { jobKey: `create_sandbox:${runId}:${sandbox.job}:${sandbox.sliceId}:${next}` },
  );
  await appendRunEvent(tx, {
    runId,
    type: 'sandbox.resumed',
    data: { generation: next, job: sandbox.job, cold: true },
  });
  deps.logger.info(
    { runId, sandboxId: sandbox.id, job: sandbox.job, sliceId: sandbox.sliceId, generation: next },
    'cold-paused sandbox started again',
  );
  return true;
}

/** Resumes one paused slice or demo sandbox once its run's relay is back. */
async function resumeSliceSandbox(
  runId: string,
  sandboxId: string,
  deps: PauseDeps,
): Promise<void> {
  const { sandbox, run } = await sliceAndRun(deps, runId, sandboxId);
  if (sandbox && sandbox.job !== 'main' && isColdPaused(sandbox))
    return restartColdPaused(deps, sandbox);
  if (!sandbox || !run || !sandbox.providerSandboxId || sandbox.status !== 'paused')
    return;
  if (RELAY_DOWN.has(run.status)) return;
  await deps.sandboxes.resume(sandbox.providerSandboxId);
  const now = deps.clock.now();
  await withTx(deps.db, async (tx) => {
    // Lock order: run → sandbox (the event below needs the run after the sandbox's update).
    await tx.select({ id: runs.id }).from(runs).where(eq(runs.id, runId)).for('update');
    const [resumed] = await tx
      .update(sandboxes)
      .set({ status: 'running', lastSeenAt: now, updatedAt: now })
      .where(and(eq(sandboxes.id, sandboxId), eq(sandboxes.status, 'paused')))
      .returning({ id: sandboxes.id });
    if (resumed)
      await appendRunEvent(tx, {
        runId,
        type: 'sandbox.resumed',
        data: { generation: sandbox.generation, job: sandbox.job },
      });
  });
  deps.logger.info({ runId, sandboxId, job: sandbox.job }, 'slice sandbox resumed');
}

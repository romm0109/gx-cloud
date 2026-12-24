import {
  runs,
  sandboxes,
  type RelayRestartTo,
  type RunStatus,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { settlePublishedRun } from '../prs/slice-publish.js';
import { shutDownSandboxes } from '../runs/commands.js';
import { appendProgress, destroyRunSandbox } from '../runs/service.js';
import { moveRun } from '../runs/state.js';
import {
  restartHeldDemos,
  settleDemo,
  skippedDemo,
  slicesWaitingForDemo,
} from './demo-jobs.js';
import { heldSlices, restartHeldSlices } from './github-wait.js';
import { pauseSliceSandboxes, resumeSliceSandboxes } from './pause-jobs.js';
import type { RunRow } from './service.js';
import { destroySandboxRow, scheduleSlices, slicesLeft } from './slice-jobs.js';
import { settleSlicedRun } from './slice-recovery.js';
import { buildsInSliceSandboxes, usesLoginRelay } from './slice-mode.js';
import { requestSandbox } from './admission.js';

/**
 * Bringing a Claude subscription run's login relay back (R6). Only the run's main sandbox is
 * signed in to Claude; its slice and demo sandboxes reach Claude through its relay. When that
 * sandbox is gone while something still needs Claude (the run waited for GitHub, which shuts every
 * sandbox down, or the relay host died on its own) a new main sandbox starts, restores the run's
 * checkpoint and asks the user to sign in again (`recovering → signing_in`, as after a lost
 * sandbox). Nothing that needs Claude starts before that: the slice sandboxes are paused, the demo
 * sandboxes stopped (no demo attempt counted). Once signed in (`afterRelaySignedIn`) the run goes
 * back to `relay_restart_to` and the held slices and demos start again. If nobody signs in, a run
 * that only had demos left publishes without them (`relaySignInTimedOut`).
 */

export const RELAY_RESTART_PROGRESS =
  'Starting the workspace that holds your Claude sign-in again. Sign in to Claude to go on.';

export const RELAY_SIGN_IN_TIMEOUT_DETAIL =
  'Nobody signed in to Claude again, so the demo couldn’t be recorded.';

const LIVE = ['creating', 'running', 'paused'] as const;
const FROM: readonly RunStatus[] = ['waiting_for_github', 'opening_prs', 'running'];
const PLANNED: readonly string[] = ['running', 'opening_prs'];

type RelayDeps = Pick<Deps, 'jobs' | 'clock' | 'logger' | 'config'>;

/** Whether the run needs the login relay: a Claude subscription run that builds in slice sandboxes. */
export const needsLoginRelay = (run: Pick<RunRow, 'provider' | 'accessMode'>): boolean =>
  usesLoginRelay(run) && buildsInSliceSandboxes(run);

/**
 * Starts the run's main sandbox again for the login relay: the run moves to `recovering` and goes
 * back to `to` once signed in. Does nothing (false) for a run that doesn't use the relay, isn't
 * in `waiting_for_github`, `opening_prs` or `running`, is already restarting its relay, or has no
 * checkpoint saved after planning (a new main sandbox without one would plan the run again).
 */
export async function restartLoginRelay(
  tx: Tx,
  deps: RelayDeps,
  runId: string,
  to: RelayRestartTo,
): Promise<boolean> {
  const [run] = await tx.select().from(runs).where(eq(runs.id, runId)).for('update');
  if (!run || !needsLoginRelay(run) || !FROM.includes(run.status)) return false;
  if (run.relayRestartTo) return false;
  // Restored from a checkpoint saved once the slices were planned, the main sandbox only signs in
  // and relays (`mainJobPhase`); without one it would plan the run again.
  if (!run.checkpointRef || !PLANNED.includes(run.checkpointPhase ?? '')) {
    deps.logger.warn({ runId }, 'the login relay can’t start again: no checkpoint past planning');
    return false;
  }
  const now = deps.clock.now();
  const [main] = await tx
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')))
    .orderBy(desc(sandboxes.generation))
    .limit(1);
  if (main) await destroySandboxRow(tx, deps, main, 'relay_restart');
  // A demo can't record without Claude: it starts again once signed in, from attempt 1.
  const demos = await tx
    .select()
    .from(sandboxes)
    .where(
      and(
        eq(sandboxes.runId, runId),
        eq(sandboxes.job, 'demo'),
        inArray(sandboxes.status, [...LIVE]),
        isNull(sandboxes.destroyedAt),
      ),
    );
  for (const d of demos) await destroySandboxRow(tx, deps, d, 'relay_restart');
  await pauseSliceSandboxes(tx, deps, runId);
  await moveRun(
    tx,
    runId,
    'recovering',
    { relayRestartTo: to, githubHoldUntil: null, relayFailures: 0 },
    { logger: deps.logger, now, eventData: { reason: 'relay_restart', resumeStatus: to } },
  );
  await appendProgress(tx, runId, RELAY_RESTART_PROGRESS);
  const next = (main?.generation ?? 0) + 1;
  await requestSandbox(
    tx,
    deps,
    'started',
    { runId, generation: next, keepRestarts: true },
    { jobKey: `create_sandbox:${runId}:${next}` },
  );
  deps.logger.warn({ runId, generation: next, to }, 'starting the login relay again');
  return true;
}

/**
 * The new main sandbox signed in (`signed_in`, the run `signing_in` with `relay_restart_to`): the
 * run goes back, the paused slice sandboxes go on, the held slices and demos start again. Returns
 * the status the run moved to.
 */
export async function afterRelaySignedIn(
  tx: Tx,
  deps: Deps,
  run: RunRow,
  patch: Partial<typeof runs.$inferInsert>,
): Promise<RunStatus> {
  const now = deps.clock.now();
  const to: RelayRestartTo = run.relayRestartTo ?? 'opening_prs';
  await moveRun(tx, run.id, to, { ...patch, relayRestartTo: null }, { logger: deps.logger, now });
  await resumeSliceSandboxes(tx, deps, run.id);
  if (to === 'running') {
    await restartHeldSlices(tx, deps, run.id);
    await scheduleSlices(tx, deps, run.id);
  }
  const demos = await restartHeldDemos(tx, deps, run.id);
  if (to === 'running') await settleSlicedRun(tx, deps, run.id);
  else if (demos === 0) await settlePublishedRun(tx, deps, run.id);
  deps.logger.info({ runId: run.id, to, demos }, 'the login relay is back');
  return to;
}

/**
 * Nobody signed in within the window while the relay restarted. A run that only had demos left
 * publishes without them ("No demo", one `demo_skipped` each) and returns true. A run with slices
 * left to build returns false: the sign-in timeout ends it, as after any lost sandbox.
 */
export async function relaySignInTimedOut(
  tx: Tx,
  deps: Deps,
  run: RunRow,
): Promise<boolean> {
  if (run.relayRestartTo !== 'opening_prs') return false;
  if ((await heldSlices(tx, run.id)).length > 0 || (await slicesLeft(tx, run.id))) return false;
  const now = deps.clock.now();
  await moveRun(
    tx,
    run.id,
    'opening_prs',
    {
      relayRestartTo: null,
      signInUrl: null,
      signInUserCode: null,
      signInExpiresAt: null,
      signInLinkDueAt: null,
    },
    { logger: deps.logger, now, eventData: { reason: 'sign_in_timeout' } },
  );
  await shutDownSandboxes(tx, run.id);
  await destroyRunSandbox(tx, deps, run.id);
  const waiting = await slicesWaitingForDemo(tx, run.id);
  for (const slice of waiting)
    await settleDemo(tx, deps, run, slice, skippedDemo('agent_failed', RELAY_SIGN_IN_TIMEOUT_DETAIL), 1);
  if (waiting.length === 0) await settlePublishedRun(tx, deps, run.id);
  deps.logger.warn(
    { runId: run.id, slices: waiting.length },
    'nobody signed in to Claude again: the slices publish without their demos',
  );
  return true;
}

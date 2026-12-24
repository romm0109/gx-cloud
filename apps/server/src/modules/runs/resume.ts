import type { RunDetail } from '@graph-execution-cloud/contracts';
import {
  runEvents,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  tasks,
  usageDays,
  users,
  withTx,
  type Tx,
} from '@graph-execution-cloud/db';
import { fromApiId } from '@graph-execution-cloud/shared';
import { and, desc, eq, inArray, isNotNull, notInArray, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { appendRunEvent } from '../events/service.js';
import { limitsFor, utcDay } from '../usage/limits.js';
import { checkResumeAccess } from './checks.js';
import { dropOldCommands } from './commands.js';
import { resumeRefusal, resumeSlices } from './resumable.js';
import {
  checkStartInTx,
  getRunDetail,
  notifyIfNoHours,
  runNotFound,
} from './service.js';
import { moveRun } from './state.js';
import { requestSandbox } from '../sandboxes/admission.js';

export { RESUME_WINDOW_MS } from './resumable.js';

const notResumable = (why: string) => new AppError(409, 'not_resumable', why);

/** The slice states a slice still being built is in. */
const OPEN = ['pending', 'running', 'testing', 'recovering'];

/**
 * Resumes a cancelled run (R9; cancelled by the user or because the AI provider stayed
 * unavailable, R4.4): same run row, `cancelled → starting`, a new main sandbox that
 * restores the run's checkpoint (signing in again in subscription mode). The slices that were
 * still open at the cancel go back to `pending` with their checkpoints, so their next sandbox
 * (`scheduleSlices`, generation + 1) restores them, with the run's remaining compute
 * (`compute_used_ms` is kept). Passed and published slices stay as they are, and a draft PR is
 * updated in place (made ready) once its slice passes. Free: no charge row. Allowed when
 * `resumeRefusal` finds nothing (cancelled by the user or `ai_unavailable`, less than 7 days ago,
 * saved work). It clears the AI provider's reset time and every `waiting_for_ai_since`.
 * Refused like a start (R4.6, `checkStartInTx`): `active_run_limit`, `no_hours`, and `low_hours`
 * unless `acceptLowHours`, on the balance left once a refunded run's hours of today count again
 * (`unrefundHours`; a refusal rolls that back); and `checkResumeAccess`: `github_not_connected`,
 * `github_revoked`, `claude_access_missing`, `codex_access_missing`. The cancelled run itself isn't
 * active, so it doesn't count.
 */
export async function resumeRun(
  deps: Deps,
  userId: string,
  apiId: string,
  opts: { acceptLowHours?: boolean } = {},
): Promise<RunDetail> {
  let runId: string;
  try {
    runId = fromApiId('run', apiId);
  } catch {
    throw runNotFound(apiId);
  }
  const now = deps.clock.now();
  const [seen] = await deps.db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.userId, userId)))
    .limit(1);
  // A run that can't be resumed at all says so below, whatever access is missing.
  if (seen && !resumeRefusal(seen, await resumeSlices(deps.db, runId), now))
    await checkResumeAccess(deps, seen);
  let locked: typeof users.$inferSelect | undefined;
  try {
    await withTx(deps.db, async (tx) => {
      // Lock order as in `startRun`: the user (serializes the user's starts and resumes), then the run.
      [locked] = await tx
        .select()
        .from(users)
        .where(eq(users.id, userId))
        .for('update');
      const [run] = await tx
        .select()
        .from(runs)
        .where(eq(runs.id, runId))
        .for('update');
      if (!locked || !run || run.userId !== userId) throw runNotFound(apiId);
      const why = resumeRefusal(run, await resumeSlices(tx, runId), now);
      if (why) throw notResumable(why);
      // First: the hours a refunded cancel gave back are used again, so the balance check counts them.
      await unrefundHours(tx, runId, now);
      await checkStartInTx(tx, locked, limitsFor(locked.plan), now, {
        acceptLowHours: opts.acceptLowHours,
        tool: 'resume_run',
      });
      await reopen(deps, tx, run, now);
    });
  } catch (err) {
    if (locked) await notifyIfNoHours(deps, locked, err);
    throw err;
  }
  return getRunDetail(deps, userId, apiId);
}

/** The resume's writes, in its transaction, after the checks. */
async function reopen(
  deps: Deps,
  tx: Tx,
  run: typeof runs.$inferSelect,
  now: Date,
): Promise<void> {
  const runId = run.id;
  const [last] = await tx
    .select({ generation: sandboxes.generation })
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')))
    .orderBy(desc(sandboxes.generation))
    .limit(1);
  const next = (last?.generation ?? 0) + 1;
  const reopened = await reopenSlices(tx, runId, now);
  await tx
    .update(sandboxes)
    .set({ waitingForAiSince: null, updatedAt: now })
    .where(
      and(eq(sandboxes.runId, runId), isNotNull(sandboxes.waitingForAiSince)),
    );
  await dropOldCommands(tx, runId, now);
  await moveRun(
    tx,
    runId,
    'starting',
    {
      cancelRequestedAt: null,
      endedAt: null,
      endReason: null,
      endDetail: null,
      endKind: null,
      endCause: null,
      // The new sandbox restores the checkpoint and goes on where it was saved.
      resumeStatus: 'running',
      recoveryCount: Math.max(run.recoveryCount, 1),
      stepStartedAt: now,
      // A new wait for the AI provider starts from scratch (`ai_unavailable`).
      aiResetsAt: null,
      waitingForAiSince: null,
      // The resumed run spends the user's hours again (a later refunding end refunds again).
      hoursRefundedAt: null,
    },
    { logger: deps.logger, now, eventData: { resumed: true } },
  );
  await requestSandbox(
    tx,
    deps,
    'started',
    // A resume isn't a recovery: the new sandbox keeps the restart count.
    { runId, generation: next, keepRestarts: true },
    { jobKey: `create_sandbox:${runId}:${next}` },
  );
  deps.logger.info(
    { runId, generation: next, slices: reopened },
    'run resumed',
  );
}

/**
 * A cancel that refunded the run gave its hours back. Resumed, it works on: today's row counts
 * again (the stretches it adds land on it), while rows of earlier days stay refunded.
 */
async function unrefundHours(tx: Tx, runId: string, now: Date): Promise<void> {
  await tx
    .update(usageDays)
    .set({ refundReason: null, refundedAt: null, updatedAt: now })
    .where(and(eq(usageDays.runId, runId), eq(usageDays.day, utcDay(now))));
}

/**
 * The slices the cancel stopped (`openSlices` on the cancel's `run.status` event) go back to
 * `pending`, keeping their checkpoints; their tasks that weren't merged start again. A slice
 * that passed is never reopened. Returns the reopened slices' numbers.
 */
async function reopenSlices(
  tx: Tx,
  runId: string,
  now: Date,
): Promise<number[]> {
  const [cancel] = await tx
    .select({ data: runEvents.data })
    .from(runEvents)
    .where(
      and(
        eq(runEvents.runId, runId),
        eq(runEvents.type, 'run.status'),
        sql`${runEvents.data}->>'cancelRequested' = 'true'`,
      ),
    )
    .orderBy(desc(runEvents.id))
    .limit(1);
  const stopped = new Set(
    (cancel?.data as { openSlices?: number[] } | undefined)?.openSlices ?? [],
  );
  const rows = await tx
    .select()
    .from(slices)
    .where(eq(slices.runId, runId))
    .for('update');
  const reopen = rows.filter(
    (s) => s.state !== 'passed' && (stopped.has(s.seq) || OPEN.includes(s.state)),
  );
  if (reopen.length === 0) return [];
  const ids = reopen.map((s) => s.id);
  await tx
    .update(slices)
    .set({ state: 'pending', failureReason: null, updatedAt: now })
    .where(inArray(slices.id, ids));
  await tx
    .update(sliceRepos)
    .set({ notDoneReason: null })
    .where(inArray(sliceRepos.sliceId, ids));
  await tx
    .update(tasks)
    .set({
      state: 'not_started',
      activity: null,
      startedAt: null,
      longWarnedAt: null,
      finishedAt: null,
      updatedAt: now,
    })
    .where(
      and(
        eq(tasks.runId, runId),
        inArray(tasks.sliceId, ids),
        notInArray(tasks.state, ['merged', 'dropped']),
      ),
    );
  for (const s of reopen)
    await appendRunEvent(tx, {
      runId,
      type: 'slice.state',
      data: { sliceSeq: s.seq, from: s.state, to: 'pending', reason: 'resumed' },
    });
  return reopen.map((s) => s.seq);
}

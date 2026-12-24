import type { RunStatus } from '@graph-execution-cloud/contracts';
import { runs, type Tx } from '@graph-execution-cloud/db';
import { eq, sql } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { appendRunEvent } from '../events/service.js';
import { InvalidTransition } from '../../lib/errors.js';
import { opsAlert } from '../../lib/ops-alert.js';
import { startCounting, stopCounting, syncSliceCounting } from './compute.js';

/**
 * The only table of allowed run moves (R2). The diagram shows the main flow; this has every
 * cancel and failure move.
 */
export const RUN_TRANSITIONS: Record<RunStatus, readonly RunStatus[]> = {
  // A new run waiting for a free sandbox slot (R5): its grant moves it on; a cancel ends it.
  queued: ['starting', 'cancelled', 'failed'],
  // `opening_prs` from here to `planning`: a resumed run with merged work, cancelled again.
  starting: [
    'signing_in',
    'setting_up',
    'recovering',
    'opening_prs',
    'cancelled',
    'failed',
  ],
  signing_in: [
    'setting_up',
    'planning',
    'running',
    'recovering',
    'opening_prs',
    'cancelled',
    'failed',
  ],
  setting_up: ['planning', 'recovering', 'opening_prs', 'cancelled', 'failed'],
  planning: [
    'waiting_for_you',
    'running',
    'recovering',
    'opening_prs',
    'cancelled',
    'failed',
  ],
  waiting_for_you: [
    'planning',
    'running',
    'recovering',
    'opening_prs',
    'cancelled',
    'failed',
  ],
  running: [
    'waiting_for_you',
    'opening_prs',
    // Every slice left waits for GitHub (its sandbox couldn't download the repo).
    'waiting_for_github',
    'recovering',
    'cancelled',
    'failed',
  ],
  recovering: [
    'signing_in',
    'setting_up',
    'planning',
    'running',
    'opening_prs',
    'cancelled',
    'failed',
  ],
  // `recovering`: a Claude subscription run's main sandbox comes back to relay the login (R6).
  opening_prs: ['waiting_for_github', 'recovering', 'done', 'partial', 'cancelled', 'failed'],
  // GitHub is back: publishing goes on (`opening_prs`), the slices that waited build again
  // (`running`), or the login relay comes back first (`recovering`).
  waiting_for_github: ['opening_prs', 'running', 'recovering', 'partial', 'cancelled', 'failed'],
  // A cancelled run can be resumed (R9): `cancelled → starting`.
  cancelled: ['starting'],
  done: [],
  partial: [],
  failed: [],
};

export interface MoveOptions {
  logger?: Pick<Deps['logger'], 'error'>;
  now?: Date;
  /** Extra fields of the `run.status` event (e.g. `resumeStatus`, `endReason`). */
  eventData?: Record<string, unknown>;
}

/**
 * The only writer of `runs.status`. Locks the run, checks `RUN_TRANSITIONS`, sets `patch` with
 * the new status and appends the `run.status` event (history only). A refused move writes an
 * `ops_alert` and throws `InvalidTransition`. Also sets `step_started_at = now`. Compute starts
 * counting on entering `running` and stops on leaving it.
 */
export async function moveRun(
  tx: Tx,
  runId: string,
  to: RunStatus,
  patch: Partial<typeof runs.$inferInsert> = {},
  opts: MoveOptions = {},
): Promise<{ from: RunStatus }> {
  const now = opts.now ?? new Date();
  const logger = opts.logger ?? console;
  const [run] = await tx
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId))
    .for('update');
  const from = run?.status ?? null;
  if (!from || !RUN_TRANSITIONS[from].includes(to)) {
    opsAlert(logger as Pick<Deps['logger'], 'error'>, {
      runId,
      check: 'invalid_transition',
      kind: 'ours',
      cause: from
        ? `Refused move ${from} → ${to}.`
        : `Refused move to ${to}: the run doesn't exist.`,
    });
    throw new InvalidTransition(runId, from, to);
  }
  await tx
    .update(runs)
    .set({ ...patch, status: to, stepStartedAt: now, updatedAt: sql`now()` })
    .where(eq(runs.id, runId));
  await appendRunEvent(tx, {
    runId,
    type: 'run.status',
    data: { ...opts.eventData, from, to },
  });
  // A sliced run counts while a slice builds (`syncSliceCounting`: in its slice sandbox, or in the
  // main sandbox of a Codex subscription run), not while it's `running`.
  if (to === 'running') {
    if (!run) await startCounting(tx, runId, now);
    // Back from `waiting_for_you`: slices still building count again.
    else await syncSliceCounting(tx, runId, now);
  }
  // Counting only happens in `running`: any other move stops it (a no-op when it isn't counting).
  else await stopCounting(tx, runId, now);
  return { from };
}

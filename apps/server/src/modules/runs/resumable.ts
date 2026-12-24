import { slices, type Db, type Tx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';

/**
 * A cancelled run (by the user, or because the AI provider stayed unavailable) can be resumed for
 * 7 days; its checkpoints (run and slice) are kept that long. A run that ran out of hours
 * (`out_of_hours`) gets 30 days (`OUT_OF_HOURS_RESUME_WINDOW_MS`).
 */
export const RESUME_WINDOW_MS = 7 * 24 * 3600_000;
export const OUT_OF_HOURS_RESUME_WINDOW_MS = 30 * 24 * 3600_000;

/** The resume window of a run that ended with `endReason`. */
export function resumeWindowMs(endReason: string | null): number {
  return endReason === 'out_of_hours'
    ? OUT_OF_HOURS_RESUME_WINDOW_MS
    : RESUME_WINDOW_MS;
}

export const NOT_CANCELLED = "This run isn't cancelled.";
export const TOO_LATE = 'This run was cancelled more than 7 days ago.';
export const TOO_LATE_OUT_OF_HOURS =
  'This run was cancelled more than 30 days ago.';
export const NO_SAVED_WORK = 'This run has no saved work to resume.';

/** What a resume looks at: the run and, per slice, its checkpoint. */
export interface ResumeRun {
  status: string;
  endReason: string | null;
  endedAt: Date | null;
  checkpointRef: string | null;
}
export interface ResumeSlice {
  checkpointRef: string | null;
}

/** The end reasons of a cancelled run that can be resumed. */
const RESUMABLE_REASONS = new Set([
  'user_cancelled',
  'ai_unavailable',
  'out_of_hours',
]);

/**
 * Why the run can't be resumed now (R9, R4.4), or null when it can: it must be cancelled (by the
 * user, `ai_unavailable` or `out_of_hours`), within the window (7 days, 30 for `out_of_hours`), with saved work (a run or slice checkpoint).
 */
export function resumeRefusal(
  run: ResumeRun,
  sliceRows: ResumeSlice[],
  now: Date,
): string | null {
  if (
    run.status !== 'cancelled' ||
    run.endReason === null ||
    !RESUMABLE_REASONS.has(run.endReason)
  )
    return NOT_CANCELLED;
  const window = resumeWindowMs(run.endReason);
  if (!run.endedAt || now.getTime() - run.endedAt.getTime() > window)
    return window === OUT_OF_HOURS_RESUME_WINDOW_MS
      ? TOO_LATE_OUT_OF_HOURS
      : TOO_LATE;
  if (!run.checkpointRef && !sliceRows.some((s) => s.checkpointRef !== null))
    return NO_SAVED_WORK;
  return null;
}

/** Until when the run can be resumed (`endedAt` + the reason's window, ISO), or null when it can't be now. */
export function resumableUntil(
  run: ResumeRun,
  sliceRows: ResumeSlice[],
  now: Date,
): string | null {
  if (resumeRefusal(run, sliceRows, now) !== null) return null;
  return new Date(run.endedAt!.getTime() + resumeWindowMs(run.endReason)).toISOString();
}

/** The run's slices as `resumeRefusal` needs them. */
export async function resumeSlices(
  db: Db | Tx,
  runId: string,
): Promise<ResumeSlice[]> {
  return db
    .select({ checkpointRef: slices.checkpointRef })
    .from(slices)
    .where(eq(slices.runId, runId));
}

// Status rules: docs/design/dashboard/README.md#status-rules
import type { IconName } from '../components/Icon';
import {
  gitHostText,
  RUN_STATUS_LABELS,
  type SliceState,
} from '@graph-execution-cloud/contracts';
import type { Phase } from '../components/ui';
import type { Autonomy, Run, RunStatus, Task, TaskState } from './types';

export type Tone =
  'need' | 'need-soft' | 'need-line' | 'prog' | 'ok' | 'warn' | 'err' | 'neu';

export interface StatusLook {
  label: string;
  tone: Tone;
  icon: IconName;
}

const RUN: Record<RunStatus, StatusLook> = {
  queued: { label: RUN_STATUS_LABELS.queued, tone: 'neu', icon: 'dash' },
  starting: { label: RUN_STATUS_LABELS.starting, tone: 'neu', icon: 'dash' },
  signing_in: {
    label: RUN_STATUS_LABELS.signing_in,
    tone: 'need',
    icon: 'lock',
  },
  setting_up: {
    label: RUN_STATUS_LABELS.setting_up,
    tone: 'prog',
    icon: 'run',
  },
  planning: { label: RUN_STATUS_LABELS.planning, tone: 'prog', icon: 'run' },
  waiting_for_you: {
    label: RUN_STATUS_LABELS.waiting_for_you,
    tone: 'need',
    icon: 'need',
  },
  running: { label: RUN_STATUS_LABELS.running, tone: 'prog', icon: 'run' },
  recovering: {
    label: RUN_STATUS_LABELS.recovering,
    tone: 'warn',
    icon: 'recover',
  },
  opening_prs: {
    label: RUN_STATUS_LABELS.opening_prs,
    tone: 'prog',
    icon: 'run',
  },
  // Neither active nor ended: the user reconnects GitHub to publish (run-retry PRD §7.10).
  waiting_for_github: {
    label: gitHostText(RUN_STATUS_LABELS.waiting_for_github),
    tone: 'need',
    icon: 'need',
  },
  done: { label: RUN_STATUS_LABELS.done, tone: 'ok', icon: 'check' },
  partial: {
    label: RUN_STATUS_LABELS.partial,
    tone: 'warn',
    icon: 'halfCircle',
  },
  cancelled: { label: RUN_STATUS_LABELS.cancelled, tone: 'neu', icon: 'dash' },
  failed: { label: RUN_STATUS_LABELS.failed, tone: 'err', icon: 'x' },
};

/**
 * A status this dashboard doesn't know yet (a newer server, PRD risk 5): a neutral look with the
 * status in words, never a crash.
 */
export function unknownStatusLook(status: string): StatusLook {
  const words = String(status ?? '')
    .replace(/_/g, ' ')
    .trim();
  return {
    label: words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Unknown',
    tone: 'neu',
    icon: 'dash',
  };
}

export const NEEDS_INPUT: StatusLook = {
  label: 'Needs your input',
  tone: 'need',
  icon: 'need',
};
export const PAUSED: StatusLook = {
  label: 'Paused, waiting for you',
  tone: 'need-line',
  icon: 'pause',
};

/** Paused isn't a stored status (data model §7): the API derives `run.paused`. */
export function isPaused(run: Pick<Run, 'paused'>): boolean {
  return run.paused === true;
}

export const WAITING_FOR_AI: StatusLook = {
  label: 'Waiting for the AI provider',
  tone: 'warn',
  icon: 'clock',
};

/** Whether the active run waits for the AI provider (usage limit or outage). */
export function isWaitingForAi(
  run: Pick<Run, 'status' | 'waitingForAiSince'>,
): boolean {
  return Boolean(run.waitingForAiSince) && isActive(run.status);
}

/**
 * When the AI usage resets, in the browser's locale: the time, with the date when it isn't
 * today.
 */
export function formatResetTime(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  const time = at.toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
  if (at.toDateString() === now.toDateString()) return time;
  return `${at.toLocaleDateString(undefined, { dateStyle: 'medium' })}, ${time}`;
}

/** How long a run that ran out of hours can be resumed (the server's `OUT_OF_HOURS_RESUME_WINDOW_MS`). */
const OUT_OF_HOURS_RESUME_MS = 30 * 24 * 3600_000;

/** A cancelled run that stopped for lack of hours. */
export function isOutOfHours(
  run: Pick<Run, 'status' | 'endReason' | 'end'>,
): boolean {
  return (
    run.status === 'cancelled' &&
    (run.endReason ?? run.end?.reason) === 'out_of_hours'
  );
}

export const OUT_OF_HOURS_CAN_RESUME: StatusLook = {
  label: 'Out of hours · can resume',
  tone: 'warn',
  icon: 'clock',
};

/** Whether an out-of-hours run is still inside its resume window. */
function outOfHoursResumable(
  run: Pick<Run, 'resumableUntil' | 'endedAt'>,
  now: number,
): boolean {
  if (run.resumableUntil) return new Date(run.resumableUntil).getTime() > now;
  return (
    Boolean(run.endedAt) &&
    now - new Date(run.endedAt!).getTime() <= OUT_OF_HOURS_RESUME_MS
  );
}

/**
 * The run's label: "Waiting for the AI provider" while an active run waits for the AI
 * provider, else "Needs your input" while a question is open, else its status. A paused run
 * shows `PAUSED` alongside it (`pausedLook`).
 */
export function runLook(
  run: Pick<Run, 'status' | 'questionIds' | 'paused' | 'waitingForAiSince'> &
    Partial<Pick<Run, 'endReason' | 'endedAt' | 'end' | 'resumableUntil'>>,
  hasOpenQuestion: boolean,
  now: number = Date.now(),
): StatusLook {
  if (
    isOutOfHours({
      status: run.status,
      endReason: run.endReason,
      end: run.end,
    }) &&
    outOfHoursResumable(run, now)
  )
    return OUT_OF_HOURS_CAN_RESUME;
  if (isWaitingForAi(run)) return WAITING_FOR_AI;
  if (
    hasOpenQuestion &&
    run.status !== 'waiting_for_you' &&
    (run.status === 'running' || isPaused(run))
  ) {
    return NEEDS_INPUT;
  }
  return runStatusLook(run.status);
}

/** The "Paused, waiting for you" marker shown next to the run's look, or null. */
export function pausedLook(run: Pick<Run, 'paused'>): StatusLook | null {
  return isPaused(run) ? PAUSED : null;
}

const SLICE: Record<SliceState, StatusLook> = {
  pending: { label: 'Waiting', tone: 'neu', icon: 'dash' },
  running: { label: 'Running', tone: 'prog', icon: 'run' },
  testing: { label: 'Testing', tone: 'prog', icon: 'run' },
  recovering: { label: 'Recovering', tone: 'prog', icon: 'run' },
  passed: { label: 'Passed', tone: 'ok', icon: 'check' },
  failed: { label: 'Failed', tone: 'err', icon: 'x' },
  skipped: { label: 'Skipped', tone: 'neu', icon: 'dash' },
};

/** A slice that was still being built when its run ended (a resume builds it on). */
export const SLICE_STOPPED: StatusLook = {
  label: 'Stopped',
  tone: 'neu',
  icon: 'dash',
};
const BUILDING: readonly SliceState[] = ['running', 'testing', 'recovering'];

/** A slice's state badge on a sliced run; a state this dashboard doesn't know reads as words. */
export function sliceLook(state: SliceState, runEnded = false): StatusLook {
  if (runEnded && BUILDING.includes(state)) return SLICE_STOPPED;
  return Object.hasOwn(SLICE, state) ? SLICE[state] : unknownStatusLook(state);
}

/** The run's phase in one word or two, for the phone's phase line. */
export const RUN_PHASE_LABELS: Partial<Record<RunStatus, string>> = {
  running: 'Building',
  recovering: 'Building',
};

/** The phase line's label: `Building` while the tasks run, else the status label. */
export function runPhaseLabel(status: RunStatus): string {
  return RUN_PHASE_LABELS[status] ?? runStatusLook(status).label;
}

export function runStatusLook(status: RunStatus): StatusLook {
  return Object.hasOwn(RUN, status) ? RUN[status] : unknownStatusLook(status);
}

/** The waiting text, on a slice row and, without a place in the queue, on a queued run. */
export const WAITING_FOR_SANDBOX = 'Waiting for a free sandbox';

/**
 * A queued run's waiting text: how many runs are ahead of it (`queuePosition` is 1-based, so 1
 * means none ahead), or just that it waits when the place isn't known (a run list summary).
 */
export function queueWaitText(
  queuePosition: number | null | undefined,
): string {
  if (queuePosition == null) return WAITING_FOR_SANDBOX;
  return `${WAITING_FOR_SANDBOX}: ${Math.max(0, queuePosition - 1)} ahead of you`;
}

export const ACTIVE_STATUSES: RunStatus[] = [
  'queued',
  'starting',
  'signing_in',
  'setting_up',
  'planning',
  'waiting_for_you',
  'running',
  'recovering',
  'opening_prs',
];

const AUTONOMY_LABELS: Record<Autonomy, string> = {
  ask: 'Ask me',
  decide: 'Decide for me',
};

/** How autonomy is shown: Ask me or Decide for me. */
/**
 * How many PRs the run's plan opens: null before there is a plan, the slice count for a
 * sliced run (2 or more), else 1 (one PR per repo).
 */
export function prCount(run: Pick<Run, 'tasks' | 'slices'>): number | null {
  if (run.tasks.length === 0) return null;
  const n = run.slices?.length ?? 0;
  return n >= 2 ? n : 1;
}

/** The run header's PR label: "One PR" or "N stacked PRs"; null before a plan. */
export function prCountLabel(
  run: Pick<Run, 'tasks' | 'slices'>,
): string | null {
  const n = prCount(run);
  if (n === null) return null;
  return n === 1 ? 'One PR' : `${n} stacked PRs`;
}

export function autonomyLabel(a: Autonomy): string {
  return AUTONOMY_LABELS[a] ?? a;
}

export function isActive(status: RunStatus) {
  return ACTIVE_STATUSES.includes(status);
}

export interface TaskLook {
  label: string;
  cls: string; // graph-execution renderer class
  tone: Tone;
}

export const TASK: Record<TaskState, TaskLook> = {
  not_started: { label: 'Not started', cls: 's-pending', tone: 'neu' },
  running: { label: 'Running', cls: 's-running', tone: 'prog' },
  validating: { label: 'Checking', cls: 's-validating', tone: 'warn' },
  merging: { label: 'Merging', cls: 's-merging', tone: 'prog' },
  merged: { label: 'Done', cls: 's-merged', tone: 'ok' },
  escalated: { label: 'Needs decision', cls: 's-escalated', tone: 'need' },
  dropped: { label: 'Dropped', cls: 's-skipped', tone: 'neu' },
  not_done: { label: 'Not done', cls: 's-excluded', tone: 'warn' },
};

/** A not-started task held by an escalation: shown as "Waiting". */
export const BLOCKED: TaskLook = {
  label: 'Waiting',
  cls: 's-waiting',
  tone: 'need-soft',
};

/** Whether the task shows as waiting (blocked and not started yet). */
export function isWaiting(t: Pick<Task, 'state' | 'blocked'>): boolean {
  return Boolean(t.blocked) && t.state === 'not_started';
}

/** How a task looks: its state's look, or `BLOCKED` while it's waiting. */
export function taskLook(t: Pick<Task, 'state' | 'blocked'>): TaskLook {
  return isWaiting(t) ? BLOCKED : TASK[t.state];
}

/** "1 h 12 min", "2 h", "45 min" */
export function formatMinutes(min: number): string {
  const h = Math.floor(min / 60);
  const m = Math.round(min % 60);
  if (h && m) return `${h} h ${m} min`;
  if (h) return `${h} h`;
  return `${m} min`;
}

/** "tasks 4, 5 and 7" */
export function joinIds(ids: number[], prefix = ''): string {
  const s = ids.map((i) => `${prefix}${i}`);
  if (s.length <= 1) return s.join('');
  return `${s.slice(0, -1).join(', ')} and ${s[s.length - 1]}`;
}

/** The dashboard's phase strip. */
export function phasesFor(): Phase[] {
  return [
    { key: 'starting', label: 'Starting' },
    { key: 'signin', label: 'Sign-in' },
    { key: 'setup', label: 'Setting up' },
    { key: 'planning', label: 'Planning' },
    { key: 'running', label: 'Running' },
    { key: 'prs', label: 'Opening PRs' },
    { key: 'done', label: 'Done' },
  ];
}

/**
 * Whether the run waits for the user before any task started: the plan approval, or a question
 * the planner asked. A question asked while the tasks run waits later than that.
 */
export function waitsBeforeWork(run: Pick<Run, 'status' | 'tasks'>): boolean {
  return (
    run.status === 'waiting_for_you' &&
    run.tasks.every((t) => t.state === 'not_started')
  );
}

export function currentPhase(
  run: Pick<Run, 'status' | 'tasks'>,
  phases: Phase[],
  /** The plan approval is open. */
  approval = false,
): { index: number; label?: string } {
  const at = (k: string) => phases.findIndex((p) => p.key === k);
  const done = run.tasks.filter((t) => t.state === 'merged').length;
  switch (run.status) {
    case 'queued':
      // Before the first step: no step is current until a sandbox frees up.
      return { index: -1 };
    case 'starting':
      return { index: at('starting') };
    case 'signing_in':
      return { index: at('signin'), label: 'Waiting for sign-in' };
    case 'setting_up':
      return { index: at('setup') };
    case 'planning':
      return { index: at('planning') };
    case 'waiting_for_you':
      if (approval)
        return {
          index: at('planning'),
          label: 'Planning · waiting for approval',
        };
      return waitsBeforeWork(run)
        ? { index: at('planning'), label: 'Planning · waiting for your answer' }
        : {
            index: at('running'),
            label: `Waiting for your answer · ${done} of ${run.tasks.length} done`,
          };
    case 'running':
    case 'recovering':
      return {
        index: at('running'),
        label: `Running · ${done} of ${run.tasks.length} done`,
      };
    case 'opening_prs':
      return { index: at('prs') };
    case 'done':
      return { index: phases.length };
    case 'waiting_for_github':
      return { index: at('prs'), label: gitHostText('Waiting for GitHub') };
    case 'failed':
      return {
        index: run.tasks.length ? at('running') : at('setup'),
        label: `${run.tasks.length ? 'Running' : 'Setting up'} · failed`,
      };
    case 'partial':
      return { index: at('done'), label: 'Partly done' };
    case 'cancelled':
      return { index: at('running'), label: 'Cancelled' };
    default:
      // A status this dashboard doesn't know yet (PRD risk 5).
      return { index: 0, label: runStatusLook(run.status).label };
  }
}

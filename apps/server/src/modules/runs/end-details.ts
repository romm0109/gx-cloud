import type { EndReason } from '@graph-execution-cloud/contracts';
import { CONTACT_EMAIL } from '@graph-execution-cloud/shared';
import { GITHUB_HOLD_ENDED_DETAIL } from '../prs/github-hold.js';

/**
 * The plain explanation of a run's end (PRD §9, Clarity): what happened and what the user can
 * do next. `endRun` stores it in `runs.end_detail` when its caller gives none; the run page
 * and `get_run_status` show it.
 */

export interface EndDetailContext {
  status: 'done' | 'partial' | 'cancelled' | 'failed';
  /** Merged tasks. */
  merged: number;
  /** The `seq` of each task that's `not_done`. */
  notDone: number[];
  /** The `seq` of each dropped task. */
  dropped: number[];
  /** The failure's cause, appended to the `internal_error` message. */
  cause?: string;
  /** The command that failed during setup (`setup_failed`). */
  setupCommand?: string;
  /** The output of the failed setup; the last 50 lines are shown. */
  logTail?: string;
  /** Why repos aren't done although their tasks are (a failing `must` test case, PRD §7.4). */
  notDoneReasons?: string[];
  /** Slices skipped because a parent slice failed. */
  skippedSlices?: number[];
  /** On a sliced run: no unfinished slice has merged work, so no draft PR exists. */
  noDraftPr?: boolean;
  /** The repo whose access was lost (`repo_access_lost`), its full name (`owner/name`). */
  repo?: string;
  /** When the AI provider said its usage limit resets (`runs.ai_resets_at`, `ai_unavailable`). */
  aiResetsAt?: Date;
  /** The user's time zone (IANA), for `aiResetsAt`; UTC when missing or unknown. */
  timezone?: string;
  /** Now, to tell whether `aiResetsAt` is today in the user's time zone. */
  now?: Date;
}

/** A time zone `Intl` knows: `timeZone`, else UTC. */
function knownZone(timeZone: string | undefined): string {
  if (!timeZone) return 'UTC';
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone });
    return timeZone;
  } catch {
    return 'UTC';
  }
}

/**
 * `14:30` in the user's time zone, with the date when it isn't today there (`14:30 on 3 December`).
 * The end message is written once, on the server, when the run ends: the user's locale isn't known
 * there (accounts store only `timezone`), so the time is always 24-hour, day before month. The run
 * page and `get_run_status` carry `aiResetsAt` as ISO for clients to show in their own locale.
 */
export function formatResetAt(
  at: Date,
  timeZone: string | undefined,
  now: Date = new Date(),
): string {
  const tz = knownZone(timeZone);
  const time = new Intl.DateTimeFormat('en-GB', {
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    timeZone: tz,
  }).format(at);
  const day = (d: Date) =>
    new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: tz,
    }).format(d);
  if (day(at) === day(now)) return time;
  const date = new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'long',
    timeZone: tz,
  }).format(at);
  return `${time} on ${date}`;
}

/** `#4`, `#4 and #5`, `#4, #5 and #6`. */
export function seqList(seqs: number[]): string {
  const s = [...seqs].sort((a, b) => a - b).map((n) => `#${n}`);
  if (s.length <= 1) return s.join('');
  return `${s.slice(0, -1).join(', ')} and ${s[s.length - 1]}`;
}

/** `2 h`, `1 h 30 min`, `45 min`. */
export function formatLimit(ms: number): string {
  const min = Math.round(ms / 60_000);
  const h = Math.floor(min / 60);
  const m = min % 60;
  if (h === 0) return `${m} min`;
  return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

const tasksPhrase = (seqs: number[]) =>
  `${seqs.length === 1 ? 'task' : 'tasks'} ${seqList(seqs)}`;
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export function endDetailFor(
  reason: EndReason | string | null,
  ctx: EndDetailContext,
): string | null {
  switch (reason) {
    case 'user_cancelled':
      return 'You cancelled this run.';

    case 'compute_limit':
      return "Today's working hours ran out. Finished work is in the pull requests.";

    case 'approval_expired':
      return "The plan wasn't approved in time. You weren't charged.";

    case 'sign_in_timeout':
      return "Nobody signed in within 30 minutes. You weren't charged.";

    case 'internal_error': {
      const head = "Failed: this was our fault. You weren't charged.";
      return ctx.cause ? `${head} ${ctx.cause}` : head;
    }

    case 'github_revoked':
      return GITHUB_HOLD_ENDED_DETAIL;

    case 'ai_unavailable':
      if (ctx.aiResetsAt)
        return `The AI provider's usage limit was reached, and it resets at ${formatResetAt(ctx.aiResetsAt, ctx.timezone, ctx.now)}. Finished work is in the pull requests. Resume the run after that, within 7 days.`;
      return "The AI provider couldn't be reached for an hour, so the run stopped. Finished work is in the pull requests. You can resume the run within 7 days.";

    case 'out_of_hours':
      return `You ran out of working hours, so the run saved its work and stopped. Finished work is in the pull requests. Need more hours? Email ${CONTACT_EMAIL}. You can resume the run within 30 days.`;

    case 'repo_access_lost':
      return `Access to ${ctx.repo ?? 'the repo'} wasn't restored within 7 days.`;

    case 'setup_failed': {
      const head = `Your repo doesn't install or build here: \`${ctx.setupCommand ?? 'the setup command'}\` failed. Add \`.gx/setup.json\` with working commands. You weren't charged.`;
      const tail = ctx.logTail
        ? ctx.logTail.split('\n').slice(-50).join('\n')
        : '';
      return tail ? `${head}\n${tail}` : head;
    }

    default:
      if (ctx.status === 'partial') {
        const left = [...ctx.notDone, ...ctx.dropped];
        const verb = left.length === 1 ? "wasn't" : "weren't";
        const what =
          left.length > 0
            ? `${capital(tasksPhrase(left))} ${verb} finished. `
            : '';
        const failing = [...new Set(ctx.notDoneReasons ?? [])]
          .map((r) => (/[.!?]$/.test(r) ? `${r} ` : `${r}. `))
          .join('');
        const skipped = ctx.skippedSlices?.length
          ? `${ctx.skippedSlices.length === 1 ? 'Slice' : 'Slices'} ${seqList(ctx.skippedSlices).replace(/#/g, '')} ${ctx.skippedSlices.length === 1 ? 'was' : 'were'} skipped. `
          : '';
        const tail = ctx.noDraftPr
          ? 'The passed slices have their pull requests.'
          : 'The finished work is in a draft PR.';
        if (left.length === 0 && failing && !ctx.noDraftPr)
          return `${failing}The work is in a draft PR.`;
        return `${what}${failing}${skipped}${tail}`;
      }
      return null;
  }
}

/**
 * Whether a failure means the AI provider can't be reached or the account is out of usage (AI
 * usage-limit PRD): the provider answered 429, 529, 503 or 502, the connection was refused, reset
 * or timed out, or the agent's output says the usage limit was reached. Such a failure never
 * spends a task attempt: the runner waits for the provider and tries again (`engine/ai-wait.ts`).
 */

export type AiFailure =
  | { unavailable: true; status?: number; resetsAt?: Date }
  | { unavailable: false };

/** The statuses that mean the provider is out of usage, overloaded or down. */
export const AI_UNAVAILABLE_STATUSES: ReadonlySet<number> = new Set([429, 529, 503, 502]);

/**
 * The gateway's answer when a Claude subscription run's slice or demo sandbox calls with no tunnel
 * open (`RELAY_UNAVAILABLE_MESSAGE` in `apps/server/src/egress/llm.ts`; the runner can't import it).
 */
export const RELAY_UNAVAILABLE_TEXT = 'The run’s login relay is not connected.';

const STATUS = '(429|529|503|502)';

/**
 * A line that is the provider's own error (or our call's to it): the CLI's `API Error` envelope,
 * Codex's stream errors, the gateway's or relay's answer. A status or a network error counts only
 * on such a line: the agents' tool output (a test run, a build, a server log) names statuses and
 * `ECONNREFUSED` for reasons of its own and is a normal task failure.
 */
const PROVIDER_LINE =
  /API Error|stream error|exceeded retry limit|Unable to connect to API|\banthropic\b|\bopenai\b|gateway['’]s|login relay|api\.anthropic\.com|api\.openai\.com/i;

/** A status in an API error's words; a bare number elsewhere (a line number, a port) never matches. */
const STATUS_PATTERNS: RegExp[] = [
  // `API Error: 429 {…}`, and Claude Code's `API Error: Request rejected (429) · …`.
  new RegExp(`API Error:?\\s*(?:[A-Za-z][A-Za-z ]{0,40}?\\s*)?\\(?${STATUS}\\)?(?![\\d.:])`, 'i'),
  new RegExp(`\\bstatus(?:[ _]?code)?["']?\\s*[:=]?\\s*${STATUS}\\b`, 'i'),
  new RegExp(`\\b(?:answered|unexpected status)\\s+(?:a\\s+|an\\s+|HTTP\\s+)?${STATUS}\\b`, 'i'),
  new RegExp(`\\bHTTP(?:/[\\d.]+)?\\s+${STATUS}\\b`, 'i'),
  new RegExp(`\\b${STATUS}\\s+(?:Too Many Requests|Service Unavailable|Bad Gateway|Overloaded)\\b`, 'i'),
];

const ERROR_TYPES: [RegExp, number][] = [
  [/"type"\s*:\s*"rate_limit_error"/, 429],
  [/"type"\s*:\s*"overloaded_error"/, 529],
];

const NETWORK =
  /\b(ECONNREFUSED|ECONNRESET|ETIMEDOUT)\b|socket hang up|fetch failed|Connection error|Request timed out|error sending request/i;

const USAGE_LIMIT: RegExp[] = [
  // Claude Code
  /Claude AI usage limit reached/i,
  /You['’]ve hit your (?:usage )?limit/i,
  /usage limit reached/i,
  /reached your (?:usage |rate )?limit/i,
  /limit reached\s*[∙·•]\s*resets\b/i,
  // Codex
  /\busage_limit_reached\b/,
  /\brate_limit_exceeded\b/,
];

/** The text's lines that are the provider's own error (`PROVIDER_LINE`). */
function providerLines(text: string): string[] {
  return text.split(/\r?\n/).filter((l) => PROVIDER_LINE.test(l));
}

/** The status of an API error in `lines`, when it is one of the unavailable ones. */
function statusOf(text: string, lines: string[]): number | undefined {
  for (const line of lines)
    for (const re of STATUS_PATTERNS) {
      const m = re.exec(line);
      if (m) return Number(m[1]);
    }
  for (const [re, status] of ERROR_TYPES) if (re.test(text)) return status;
  return undefined;
}

/**
 * Classifies a task failure's cause, an agent CLI's output tail or an error message. Pure. Statuses
 * and network errors count only on the provider's own error lines (`PROVIDER_LINE`); the
 * provider's error types and usage-limit messages count anywhere.
 */
export function classifyAiFailure(text: string, now: Date = new Date()): AiFailure {
  if (!text) return { unavailable: false };
  const lines = providerLines(text);
  const status = statusOf(text, lines);
  const unavailable =
    status !== undefined ||
    lines.some((l) => NETWORK.test(l)) ||
    USAGE_LIMIT.some((re) => re.test(text)) ||
    text.includes(RELAY_UNAVAILABLE_TEXT);
  if (!unavailable) return { unavailable: false };
  const resetsAt = resetOf(text, now);
  return {
    unavailable: true,
    ...(status !== undefined ? { status } : {}),
    ...(resetsAt ? { resetsAt } : {}),
  };
}

/* ---------------- When the limit resets ---------------- */

const validDate = (ms: number) => (Number.isFinite(ms) ? new Date(ms) : undefined);

/**
 * When the text says the limit resets: `|<unix seconds>` (Claude Code), a `resets_in_seconds` or
 * `retry-after` value (seconds from `now`), or a `resets <time>` phrase. Undefined when none parses.
 */
export function resetOf(text: string, now: Date): Date | undefined {
  const unix = /\|\s*(\d{9,11})\b/.exec(text);
  if (unix) return validDate(Number(unix[1]) * 1000);
  const seconds = /\b(?:resets_in_seconds|retry[-_]after)["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/i.exec(
    text,
  );
  if (seconds) return validDate(now.getTime() + Number(seconds[1]) * 1000);
  const span = resetSpan(text);
  if (span !== undefined) return validDate(now.getTime() + span);
  return resetPhrase(text, now);
}

const UNIT_MS: [RegExp, number][] = [
  [/^d/i, 24 * 3600_000],
  [/^h/i, 3600_000],
  [/^m/i, 60_000],
  [/^s/i, 1000],
];

/** Codex's `try again in 2 days 3 hours 4 minutes` (or `in 45m`), in ms; undefined when none. */
function resetSpan(text: string): number | undefined {
  const m =
    /\btry again in\s+((?:\d+(?:\.\d+)?\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[\s,]*(?:and\s+)?)+)/i.exec(
      text,
    );
  if (!m) return undefined;
  let ms = 0;
  for (const part of m[1]!.matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/gi)) {
    const unit = UNIT_MS.find(([re]) => re.test(part[2]!));
    if (unit) ms += Number(part[1]) * unit[1];
  }
  return ms > 0 ? ms : undefined;
}

/**
 * `resets 3pm`, `resets 3:30pm`, `resets at 15:00 (Europe/Berlin)`, `will reset at 3pm` (Claude
 * Code), `try again at 3:45 PM` (Codex): the next such time (UTC without a zone).
 */
function resetPhrase(text: string, now: Date): Date | undefined {
  const m =
    /\b(?:resets?\s+(?:at\s+)?|try again at\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?:\s*\(([A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)*)\))?/i.exec(
      text,
    );
  if (!m || (!m[2] && !m[3])) return undefined;
  let hour = Number(m[1]);
  const minute = m[2] ? Number(m[2]) : 0;
  const ampm = m[3]?.toLowerCase();
  if (ampm) {
    if (hour < 1 || hour > 12) return undefined;
    hour = (hour % 12) + (ampm === 'pm' ? 12 : 0);
  }
  if (hour > 23 || minute > 59) return undefined;
  const zone = m[4] && validZone(m[4]) ? m[4] : 'UTC';
  const today = datePartsIn(zone, now.getTime());
  let at = zonedToUtc(zone, today.year, today.month, today.day, hour, minute);
  // A time already past today means tomorrow.
  if (at <= now.getTime())
    at = zonedToUtc(zone, today.year, today.month, today.day + 1, hour, minute);
  return validDate(at);
}

function validZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The wall-clock date and time in `zone` at `ms`. */
function datePartsIn(zone: string, ms: number) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: zone,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(new Date(ms));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return {
    year: get('year'),
    month: get('month') - 1,
    day: get('day'),
    hour: get('hour'),
    minute: get('minute'),
    second: get('second'),
  };
}

/** `zone`'s offset from UTC at `ms`, in ms. */
function offsetAt(zone: string, ms: number): number {
  const p = datePartsIn(zone, ms);
  const asUtc = Date.UTC(p.year, p.month, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** The instant of a wall-clock time in `zone` (the day may overflow: `Date.UTC` rolls it over). */
function zonedToUtc(
  zone: string,
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): number {
  const wall = Date.UTC(year, month, day, hour, minute);
  let at = wall - offsetAt(zone, wall);
  // Once more, for a time near a daylight-saving change.
  at = wall - offsetAt(zone, at);
  return at;
}

/**
 * One of our own agents (planner, setup, arbiter, …) gave up waiting for the AI provider
 * (`AiWait` already sent `ai_unavailable`). Not an `OursError`: the runner sends no `error` and no
 * `finished`, stops its work and keeps polling commands until the server ends the run.
 */
export class AiGaveUpError extends Error {
  readonly step: string;
  constructor(message: string, step: string) {
    super(message);
    this.name = 'AiGaveUpError';
    this.step = step;
  }
}

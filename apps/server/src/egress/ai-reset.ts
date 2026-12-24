import { runs, type Db, type Tx } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';

/** The AI provider statuses that mean "out of usage" or "overloaded": their reset headers are read. */
export const AI_LIMIT_STATUSES: ReadonlySet<number> = new Set([429, 503, 529]);

type HeaderBag = Record<string, string | string[] | number | undefined>;

function header(headers: HeaderBag, name: string): string | undefined {
  const v = headers[name];
  const first = Array.isArray(v) ? v[0] : v;
  if (first === undefined) return undefined;
  const s = String(first).trim();
  return s === '' ? undefined : s;
}

/** `1s`, `6m0s`, `1h2m3s`, `250ms` or plain seconds (`2.5`), in ms; null when unreadable. */
function durationMs(value: string): number | null {
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value) * 1000;
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/gy;
  let total = 0;
  let matched = 0;
  for (let m = re.exec(value); m; m = re.exec(value)) {
    const n = Number(m[1]);
    total += m[2] === 'h' ? n * 3_600_000 : m[2] === 'm' ? n * 60_000 : m[2] === 's' ? n * 1000 : n;
    matched = re.lastIndex;
  }
  return matched > 0 && matched === value.length ? total : null;
}

const valid = (ms: number) => (Number.isFinite(ms) ? new Date(ms) : null);

/**
 * When the AI provider says its limit resets, from its answer's headers, in this order:
 * `anthropic-ratelimit-unified-reset` (unix seconds), `retry-after` (seconds from `now`, or an
 * HTTP date), `x-ratelimit-reset-requests` (OpenAI: a duration like `6m0s`, or seconds). Null
 * when none is there or readable.
 */
export function resetFromHeaders(headers: HeaderBag, now: Date): Date | null {
  const unified = header(headers, 'anthropic-ratelimit-unified-reset');
  if (unified !== undefined) {
    if (/^\d+(\.\d+)?$/.test(unified)) return valid(Number(unified) * 1000);
    const at = Date.parse(unified);
    if (!Number.isNaN(at)) return new Date(at);
  }
  const retryAfter = header(headers, 'retry-after');
  if (retryAfter !== undefined) {
    if (/^\d+(\.\d+)?$/.test(retryAfter))
      return valid(now.getTime() + Number(retryAfter) * 1000);
    const at = Date.parse(retryAfter);
    if (!Number.isNaN(at)) return new Date(at);
  }
  const openai = header(headers, 'x-ratelimit-reset-requests');
  if (openai !== undefined) {
    const ms = durationMs(openai);
    if (ms !== null) return valid(now.getTime() + ms);
  }
  return null;
}

/**
 * Stores when the AI provider's limit resets on the run (`runs.ai_resets_at`): never earlier
 * than `now`; the latest value wins. Returns the stored time.
 */
export async function recordAiReset(
  db: Db | Tx,
  runId: string,
  resetsAt: Date,
  now: Date,
): Promise<Date> {
  const at = resetsAt.getTime() < now.getTime() ? now : resetsAt;
  await db
    .update(runs)
    .set({ aiResetsAt: at, updatedAt: now })
    .where(eq(runs.id, runId));
  return at;
}

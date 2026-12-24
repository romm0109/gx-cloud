/**
 * Token usage from the agent CLIs' own reports (run metrics, `docs/prd/eval-metrics.md` §2.1):
 *
 * - Claude Code: the `{"type":"result", …}` object, once per call (`-p --output-format json` is
 *   that object alone; `stream-json`, the engine's format, ends with it as one line).
 * - Codex: the `{"type":"turn.completed","usage":{…}}` line of `codex exec --json`.
 *
 * `inputTokens` is the input that wasn't read from the cache, for both: Claude's `input_tokens`
 * already excludes it, Codex's includes its `cached_input_tokens`. Nothing here throws.
 */

export interface AgentUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The CLI's cost estimate (Claude only). */
  costUsd: number | null;
  /** The CLI's own duration (Claude only). */
  durationMs: number | null;
  turns: number | null;
  /** The model the CLI says it used (Claude's `modelUsage`), else null. */
  model: string | null;
  /** The CLI reported an error result. */
  isError: boolean;
}

const count = (v: unknown): number =>
  typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : 0;
const numOrNull = (v: unknown): number | null =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The model of a Claude result: the `modelUsage` entry with the most output tokens. */
function mainModel(modelUsage: unknown): string | null {
  if (!isObject(modelUsage)) return null;
  let best: string | null = null;
  let most = -1;
  for (const [name, u] of Object.entries(modelUsage)) {
    const out = isObject(u) ? count(u.outputTokens ?? u.output_tokens) : 0;
    if (out > most) {
      best = name;
      most = out;
    }
  }
  return best;
}

/** The usage of a Claude Code `result` object, or null when `value` isn't one with usage. */
export function usageOfClaudeResult(value: unknown): AgentUsage | null {
  if (!isObject(value) || value.type !== 'result' || !isObject(value.usage))
    return null;
  const u = value.usage;
  const turns = numOrNull(value.num_turns);
  const duration = numOrNull(value.duration_ms);
  return {
    inputTokens: count(u.input_tokens),
    outputTokens: count(u.output_tokens),
    cacheReadTokens: count(u.cache_read_input_tokens),
    cacheWriteTokens: count(u.cache_creation_input_tokens),
    costUsd: numOrNull(value.total_cost_usd),
    durationMs: duration === null ? null : Math.round(duration),
    turns: turns === null ? null : Math.round(turns),
    model: mainModel(value.modelUsage),
    isError: value.is_error === true,
  };
}

/** The usage of a Codex `turn.completed` event, or null. */
export function usageOfCodexEvent(value: unknown): AgentUsage | null {
  if (!isObject(value) || value.type !== 'turn.completed' || !isObject(value.usage))
    return null;
  const u = value.usage;
  const cached = count(u.cached_input_tokens);
  return {
    inputTokens: Math.max(0, count(u.input_tokens) - cached),
    outputTokens: count(u.output_tokens),
    cacheReadTokens: cached,
    cacheWriteTokens: 0,
    costUsd: null,
    durationMs: null,
    turns: 1,
    model: null,
    isError: false,
  };
}

/** One line of a CLI's output: a Claude `result` line or a Codex `turn.completed` line, else null. */
export function parseAgentUsageLine(line: string): AgentUsage | null {
  const text = line.trim();
  // Cheap checks first: most lines are neither.
  if (!text.startsWith('{') || !text.includes('"usage"')) return null;
  if (!text.includes('"result"') && !text.includes('"turn.completed"'))
    return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  return usageOfClaudeResult(value) ?? usageOfCodexEvent(value);
}

/** Adds two usages (a Codex call with several turns). */
export function addUsage(a: AgentUsage, b: AgentUsage): AgentUsage {
  const plus = (x: number | null, y: number | null) =>
    x === null && y === null ? null : (x ?? 0) + (y ?? 0);
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    costUsd: plus(a.costUsd, b.costUsd),
    durationMs: plus(a.durationMs, b.durationMs),
    turns: plus(a.turns, b.turns),
    model: a.model ?? b.model,
    isError: a.isError || b.isError,
  };
}

/** The summed usage of every `turn.completed` line in `codex exec --json`'s output, or null. */
export function usageOfCodexOutput(stdout: string): AgentUsage | null {
  let total: AgentUsage | null = null;
  for (const line of stdout.split('\n')) {
    const u = parseAgentUsageLine(line);
    if (u) total = total ? addUsage(total, u) : u;
  }
  return total;
}

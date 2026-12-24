import { readFileSync } from 'node:fs';
import type { Provider } from '@graph-execution-cloud/contracts';
import { redact } from '@graph-execution-cloud/shared';
import type { z } from 'zod';
import type { AiWait } from '../engine/ai-wait.js';
import { log } from '../log.js';
import { retryWhileAiUnavailable } from './ai-retry.js';
import { runClaude } from './claude-cli.js';
import { AgentCliError, type CliRunOptions } from './cli-process.js';
import { runCodex } from './codex-cli.js';
import type { AgentUsage } from './usage.js';

/**
 * The only way our own agents (setup, planner, arbiter, demo, joint tester) run a
 * coding agent CLI: Claude Code (`claude-cli.ts`) or Codex (`codex-cli.ts`), by the run's provider.
 */

export { AgentCliError };

export interface RunAgentOptions extends CliRunOptions {
  /** The run's provider: which CLI runs. */
  provider: Provider;
  /**
   * The sandbox's shared wait for the AI provider: a failure that says the provider is
   * unavailable waits, then the same call runs again. Without it the failure is thrown.
   */
  aiWait?: AiWait | undefined;
  /** The step the call is for (`planner`, `setup`, …), for `ai_waiting` and the logs. */
  step?: string;
}

/** A CLI that was stopped or timed out: never an AI-unavailable failure, whatever its output said. */
const STOPPED = /\b(?:was stopped|timed out after)\b/;

/** One call of our own agents, as the usage sink gets it (run metrics). */
export interface AgentCallReport extends AgentUsage {
  /** The call's `step` (`planner`, `setup`, …), or `agent` when it has none. */
  step: string;
  provider: Provider;
  /** How long the CLI ran, timed by the runner. */
  durationMs: number;
  /** The call returned a reply (an invalid reply still counts as `ok`: the CLI did its work). */
  ok: boolean;
}

let usageSink: ((report: AgentCallReport) => void) | null = null;

/** Where `runAgent` reports each CLI call's usage (the runner sets it at start); null stops it. */
export function setAgentUsageSink(
  sink: ((report: AgentCallReport) => void) | null,
): void {
  usageSink = sink;
}

/** Runs one CLI call and reports its usage to the sink, whatever happens; the sink never fails it. */
async function runReported(
  provider: Provider,
  step: string,
  opts: CliRunOptions,
): Promise<string> {
  const started = Date.now();
  let usage: AgentUsage | null = null;
  const call = { ...opts, onUsage: (u: AgentUsage) => (usage = u) };
  let ok = false;
  try {
    const text = await (provider === 'codex' ? runCodex(call) : runClaude(call));
    ok = true;
    return text;
  } finally {
    const sink = usageSink;
    const reported = usage as AgentUsage | null;
    if (sink && reported) {
      try {
        sink({
          ...reported,
          step,
          provider,
          durationMs: Date.now() - started,
          ok: ok && !reported.isError,
        });
      } catch (err) {
        log.warn('recording an agent call’s usage failed', {
          step,
          error: String(err),
        });
      }
    }
  }
}

/**
 * Runs the provider's CLI and returns the model's final text. While it fails because the AI
 * provider is unavailable (429, a usage limit, …) and `aiWait` is set, it waits and runs again.
 * Each CLI call's token usage goes to the usage sink (`setAgentUsageSink`).
 */
export function runAgent(opts: RunAgentOptions): Promise<string> {
  const { provider, aiWait, step, ...rest } = opts;
  return retryWhileAiUnavailable(
    () => runReported(provider, step ?? 'agent', rest),
    {
      aiWait,
      ...(step ? { step } : {}),
      ...(rest.secrets ? { secrets: rest.secrets } : {}),
      candidate: (err) => err instanceof AgentCliError && !STOPPED.test(err.message),
    },
  );
}

/** The first JSON object or array in the agent's reply: the whole text, a fenced block, or the outermost braces. */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  const attempts: string[] = [trimmed];
  const fence = /```(?:json)?\s*\n([\s\S]*?)```/.exec(trimmed);
  if (fence) attempts.push(fence[1]!.trim());
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first >= 0 && last > first) attempts.push(trimmed.slice(first, last + 1));
  let error: unknown;
  for (const a of attempts) {
    try {
      return JSON.parse(a);
    } catch (err) {
      error = err;
    }
  }
  throw new Error(
    `The reply isn't JSON: ${error instanceof Error ? error.message : String(error)}`,
  );
}

/**
 * Runs the agent and parses its reply with `schema`. An invalid reply is retried once with the
 * problem appended to the prompt; a second one throws (the runner then reports an `error` event).
 */
export async function runAgentJson<S extends z.ZodType>(
  schema: S,
  opts: RunAgentOptions & {
    agent: string;
    /** Checks beyond the schema; a returned problem counts as an invalid reply. */
    check?: (value: z.infer<S>) => string | null;
  },
): Promise<z.infer<S>> {
  const secrets = opts.secrets ?? [];
  let prompt = opts.prompt;
  let problem = '';
  for (let attempt = 1; attempt <= 2; attempt++) {
    const text = await runAgent({ ...opts, prompt });
    try {
      const parsed = schema.safeParse(extractJson(text));
      if (parsed.success) {
        const issue = opts.check?.(parsed.data) ?? null;
        if (!issue) return parsed.data;
        problem = issue;
      } else
        problem = parsed.error.issues
          .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
          .join('; ');
    } catch (err) {
      problem = err instanceof Error ? err.message : String(err);
    }
    log.warn('the agent’s reply doesn’t match its schema', {
      agent: opts.agent,
      attempt,
      problem: redact(problem, secrets),
    });
    prompt =
      `${opts.prompt}\n\n---\nYour previous reply was rejected: ${problem}\n` +
      'Reply again with only the JSON object, matching the format above exactly.';
  }
  throw new AgentCliError(
    `The ${opts.agent} agent's reply was invalid twice: ${redact(problem, secrets)}`,
  );
}

/** Reads `prompts/<name>.md` next to this module (copied into `dist/agents/prompts/` by the build). */
export function loadPrompt(name: string): string {
  return readFileSync(new URL(`./prompts/${name}.md`, import.meta.url), 'utf8');
}

/** Replaces each `{{key}}` in `template`. */
export function fillPrompt(
  template: string,
  values: Record<string, string>,
): string {
  return template.replace(/\{\{(\w+)\}\}/g, (m, key: string) =>
    key in values ? values[key]! : m,
  );
}

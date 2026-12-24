import { tmpdir } from 'node:os';
import type { Provider } from '@graph-execution-cloud/contracts';
import { classifyAiFailure } from '../ai-unavailable.js';
import { runClaude } from '../agents/claude-cli.js';
import type { CliRunOptions } from '../agents/cli-process.js';
import { runCodex } from '../agents/codex-cli.js';
import { log } from '../log.js';
import type { AiProbeResult } from './ai-wait.js';

/** A probe through the CLI is a whole agent start: it gets longer than a direct call. */
export const CLI_PROBE_TIMEOUT_MS = 120_000;

export interface CliProbeOptions {
  provider: Provider;
  /** The light model, the one the engine's task agents use. */
  model?: string;
  /** The agent user's home (`GX_AGENT_HOME`), where a subscription sign-in lives. */
  home?: string;
  /** Replaces `runClaude` / `runCodex` (tests). */
  run?: (provider: Provider, opts: CliRunOptions) => Promise<string>;
  now: () => Date;
}

const runCli = (provider: Provider, opts: CliRunOptions) =>
  provider === 'codex' ? runCodex(opts) : runClaude(opts);

/**
 * A probe through the agents' own CLI (Claude Code or Codex), for a sandbox where no direct call
 * can tell whether the AI provider answers: a Codex subscription (its ChatGPT sign-in is the CLI's
 * own), a Claude subscription's main sandbox with no readable login. One-word prompt, no tools.
 * Unavailable only when the CLI's failure says so (`classifyAiFailure`: a usage limit, 429, …,
 * with its reset time); any other answer or failure is ok (the agents' own problem). Never throws.
 */
export function createCliProbe(opts: CliProbeOptions): () => Promise<AiProbeResult> {
  const run = opts.run ?? runCli;
  return async () => {
    try {
      await run(opts.provider, {
        prompt: 'Reply with the single word OK.',
        cwd: tmpdir(),
        tools: 'none',
        timeoutMs: CLI_PROBE_TIMEOUT_MS,
        ...(opts.model ? { model: opts.model } : {}),
        ...(opts.home ? { home: opts.home } : {}),
      });
      log.info('AI probe through the CLI answered', { provider: opts.provider });
      return { ok: true };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const ai = classifyAiFailure(message, opts.now());
      log.info('AI probe through the CLI failed', {
        provider: opts.provider,
        unavailable: ai.unavailable,
      });
      if (!ai.unavailable) return { ok: true };
      const { unavailable: _u, ...rest } = ai;
      return { ok: false, ...rest };
    }
  };
}

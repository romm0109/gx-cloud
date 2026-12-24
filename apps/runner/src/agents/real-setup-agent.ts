import { basename, dirname } from 'node:path';
import { SetupSpec, type Provider } from '@graph-execution-cloud/contracts';
import type { AiWait } from '../engine/ai-wait.js';
import { fillPrompt, loadPrompt, runAgentJson } from './agent-cli.js';
import type { SetupAgent, SetupFailure } from './types.js';

/** What every real agent needs: where it runs, the model, and the values to hide. */
export interface RealAgentOptions {
  /** The run's work folder (the repos are under it). */
  workdir: string;
  /** The run's provider: Claude Code or Codex runs the agent (default `claude`). */
  provider?: Provider;
  model?: string;
  /** The repos' test secret values, read at each call (they can change during setup). */
  secrets: () => string[];
  /** The agent user's home, where a subscription sign-in lives. */
  home?: string;
  /** Replaces `process.env` (tests). */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** The sandbox's shared wait for the AI provider, read at each call: an unavailable AI waits and retries. */
  aiWait?: () => AiWait | undefined;
}

/** `runAgent`'s AI wait options for an agent's call at `step`. */
export function aiWaitOptions(
  opts: Pick<RealAgentOptions, 'aiWait'>,
  step: string,
): { aiWait?: AiWait; step: string } {
  const aiWait = opts.aiWait?.();
  return { ...(aiWait ? { aiWait } : {}), step };
}

export const SETUP_TIMEOUT_MS = 30 * 60_000;

/**
 * The setup agent (PRD 7.6): the run's coding agent (Claude Code or Codex) inspects the repo and tries install, build, lint and
 * test itself (tools allowed: it runs in the sandbox, as `user`), then replies with the setup.
 * The setup phase runs the commands again to confirm them; tests that need a missing secret become baseline failures.
 */
export class RealSetupAgent implements SetupAgent {
  constructor(private readonly opts: RealAgentOptions) {}

  async detect(repoDir: string, failed?: SetupFailure): Promise<SetupSpec> {
    return runAgentJson(SetupSpec, {
      agent: 'setup',
      prompt: fillPrompt(loadPrompt('setup'), {
        repo: `${basename(dirname(repoDir))}/${basename(repoDir)}`,
        previous: failed
          ? [
              '## Your earlier answer failed',
              '',
              'Last time you replied with these commands:',
              '',
              '```json',
              JSON.stringify(failed.spec, null, 2),
              '```',
              '',
              `The command \`${failed.command}\` failed on the untouched repository with this output:`,
              '',
              '```',
              failed.output,
              '```',
              '',
              'Find out why and reply with corrected commands. This is the last try.',
            ].join('\n')
          : '',
      }),
      cwd: repoDir,
      provider: this.opts.provider ?? 'claude',
      ...(this.opts.model ? { model: this.opts.model } : {}),
      timeoutMs: this.opts.timeoutMs ?? SETUP_TIMEOUT_MS,
      allowTools: true,
      secrets: this.opts.secrets(),
      ...(this.opts.home ? { home: this.opts.home } : {}),
      ...(this.opts.env ? { env: this.opts.env } : {}),
      ...aiWaitOptions(this.opts, 'setup'),
    });
  }
}

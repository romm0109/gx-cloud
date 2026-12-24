import { fillPrompt, loadPrompt, runAgent } from './agent-cli.js';
import { type RealAgentOptions, aiWaitOptions } from './real-setup-agent.js';
import type { ConflictResolver } from './types.js';

/** The conflict resolver's own limit: 15 minutes (run redesign R5). */
export const CONFLICT_RESOLVER_TIMEOUT_MS = 15 * 60_000;

/**
 * The conflict resolver (run redesign R9): used only when a child slice built on two siblings still
 * conflicts. The run's strong model merges in the repo's folder (tools allowed: it runs in the
 * sandbox), resolving every conflict and committing the merge. The caller then runs the checks.
 */
export class RealConflictResolver implements ConflictResolver {
  constructor(private readonly opts: RealAgentOptions) {}

  async resolve(input: {
    repoDir: string;
    prd: string;
    conflictedFiles: string[];
  }): Promise<void> {
    await runAgent({
      prompt: fillPrompt(loadPrompt('conflict'), {
        repoDir: input.repoDir,
        prd: input.prd,
        files: input.conflictedFiles.map((f) => `- \`${f}\``).join('\n'),
      }),
      cwd: input.repoDir,
      provider: this.opts.provider ?? 'claude',
      ...(this.opts.model ? { model: this.opts.model } : {}),
      timeoutMs: this.opts.timeoutMs ?? CONFLICT_RESOLVER_TIMEOUT_MS,
      allowTools: true,
      secrets: this.opts.secrets(),
      ...(this.opts.home ? { home: this.opts.home } : {}),
      ...(this.opts.env ? { env: this.opts.env } : {}),
      ...aiWaitOptions(this.opts, 'conflict_resolver'),
    });
  }
}

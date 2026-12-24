import { DemoManifest } from '@graph-execution-cloud/contracts';
import { AiGaveUpError } from '../ai-unavailable.js';
import { redact } from '@graph-execution-cloud/shared';
import { z } from 'zod';
import { fillPrompt, loadPrompt, runAgentJson } from './agent-cli.js';
import { type RealAgentOptions, aiWaitOptions } from './real-setup-agent.js';
import {
  DEMO_FILE,
  DemoAgentError,
  type DemoAgent,
  type DemoInput,
  type TrackedSpawn,
} from './types.js';

/**
 * The agent's own limit when the step gives none. The step passes its cap (`timeoutMs`), so
 * the agent gets the whole demo budget and the step's `signal` stops it at the cap.
 */
export const DEMO_AGENT_TIMEOUT_MS = 10 * 60_000;
/** Changed files listed per repo in the prompt. */
export const CHANGED_FILES_LINES = 300;

/** What the demo agent replies when there's no demo (see `prompts/demo.md`). */
export const DemoSkipReply = z.object({
  skip: z.enum(['app_not_started', 'nothing_to_show']),
  detail: z.string().default(''),
});

/** The demo agent's reply: the manifest, or why there's none. */
export const DemoReply = z.union([DemoSkipReply, DemoManifest]);
export type DemoReply = z.infer<typeof DemoReply>;

/** The repos' test secrets as one environment (name → value). On a name two repos share, the first repo's value wins. */
export function secretEnv(input: DemoInput): Record<string, string> {
  const env: Record<string, string> = {};
  for (const repo of input.repos) {
    for (const [name, value] of Object.entries(repo.secrets))
      if (!(name in env)) env[name] = value;
  }
  return env;
}

function repoSection(repo: DemoInput['repos'][number]): string {
  const files = repo.changedFiles
    .slice(0, CHANGED_FILES_LINES)
    .map((f) => `- \`${f.path}\` (+${f.added} -${f.deleted})`);
  if (repo.changedFiles.length > CHANGED_FILES_LINES)
    files.push(
      `- … and ${repo.changedFiles.length - CHANGED_FILES_LINES} more`,
    );
  const secretNames = Object.keys(repo.secrets);
  return [
    `### \`${repo.fullName}\``,
    '',
    `- Folder: \`${repo.dir}\` (its notes: \`${repo.dir}/${DEMO_FILE}\`)`,
    `- Allowed hosts (real outside hosts the app may call): ${repo.allowedHosts.length ? repo.allowedHosts.map((h) => `\`${h}\``).join(', ') : 'none'}`,
    `- Test secrets in your environment: ${secretNames.length ? secretNames.map((n) => `\`${n}\``).join(', ') : 'none'}`,
    '- Setup (install, build, lint and test commands the run confirmed):',
    '',
    '```json',
    repo.setup ? JSON.stringify(repo.setup, null, 2) : 'null',
    '```',
    '',
    `- Changed files (${repo.changedFiles.length}):`,
    '',
    files.length ? files.join('\n') : '(none)',
  ].join('\n');
}

/** The demo agent's prompt. It holds secret names, never their values. */
export function demoPrompt(input: DemoInput, workDir: string): string {
  const list = input.tasks.length
    ? input.tasks
        .map(
          (t) => `${t.seq}. **${t.title}**${t.summary ? `: ${t.summary}` : ''}`,
        )
        .join('\n')
    : '(none)';
  // A slice's demo (stacked-slices PRD §7.5): it shows that slice only, on its own PR.
  const tasks = input.slice
    ? `This demo is for slice ${input.slice.seq} of the feature, **${input.slice.title}**: ${input.slice.summary} Show what this slice adds (its tasks below); the slices it builds on are already in the app.\n\n${list}`
    : list;
  const prompt = fillPrompt(loadPrompt('demo'), {
    workDir,
    repos: input.repos.map(repoSection).join('\n\n'),
    prd: input.prd.trim() || '(empty)',
    tasks,
  });
  // A secret value in the PRD or a task summary stays out of the prompt too.
  return redact(prompt, Object.values(secretEnv(input)));
}

/**
 * The real demo agent (run demo PRD, "The demo agent"): the run's CLI (Claude Code or Codex) with `prompts/demo.md`,
 * tools allowed, in the demo work folder. The test secrets go in its environment, never in the
 * prompt. It runs in its own process group, killed at the step's cap (`signal`) and when it
 * exits, so no app server or browser it started survives it.
 */
export class RealDemoAgent implements DemoAgent {
  constructor(private readonly opts: RealAgentOptions) {}

  async record(
    input: DemoInput,
    opts: {
      workDir: string;
      signal: AbortSignal;
      spawn: TrackedSpawn;
      timeoutMs?: number;
    },
  ): Promise<DemoManifest> {
    const secrets = [
      ...new Set([...this.opts.secrets(), ...Object.values(secretEnv(input))]),
    ];
    let reply: DemoReply;
    try {
      reply = await runAgentJson(DemoReply, {
        agent: 'demo',
        prompt: demoPrompt(input, opts.workDir),
        cwd: opts.workDir,
        provider: this.opts.provider ?? 'claude',
        ...(this.opts.model ? { model: this.opts.model } : {}),
        timeoutMs:
          this.opts.timeoutMs ?? opts.timeoutMs ?? DEMO_AGENT_TIMEOUT_MS,
        allowTools: true,
        secrets,
        extraEnv: secretEnv(input),
        processGroup: true,
        signal: opts.signal,
        ...(this.opts.home ? { home: this.opts.home } : {}),
        ...(this.opts.env ? { env: this.opts.env } : {}),
        ...aiWaitOptions(this.opts, 'demo'),
      });
    } catch (err) {
      // Gave up waiting for the AI provider: the runner stops (no skipped demo).
      if (err instanceof AiGaveUpError) throw err;
      if (opts.signal.aborted)
        throw new DemoAgentError('agent_failed', 'Stopped.');
      throw new DemoAgentError(
        'agent_failed',
        redact(err instanceof Error ? err.message : String(err), secrets),
      );
    }
    if ('skip' in reply) {
      const fallback =
        reply.skip === 'app_not_started'
          ? 'The app could not be started.'
          : 'Nothing in this change can be shown running.';
      throw new DemoAgentError(
        reply.skip,
        redact(reply.detail.trim() || fallback, secrets),
      );
    }
    return reply;
  }
}

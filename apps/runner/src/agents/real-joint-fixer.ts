import { redact } from '@graph-execution-cloud/shared';
import type { EngineCaseResult, JointFixer } from '../engine/types.js';
import { log } from '../log.js';
import { fillPrompt, loadPrompt, runAgent } from './agent-cli.js';
import { installAppKit } from './app-kit.js';
import { type RealAgentOptions, aiWaitOptions } from './real-setup-agent.js';

/** One fix round's budget. */
export const JOINT_FIX_TIMEOUT_MS = 30 * 60_000;

const failureText = (c: EngineCaseResult) =>
  `### ${c.id}: ${c.title}\n\nEvidence: ${c.note?.trim() || '(none)'}`;

/**
 * The joint phase's fixer (R9): after the joint tester reported failing cases, the run's CLI, with
 * tools, fixes the code in the joint checkouts and commits there. The engine then tests again, at
 * most `JOINT_FIX_ROUNDS` times.
 */
export class RealJointFixer implements JointFixer {
  constructor(
    private readonly opts: Omit<RealAgentOptions, 'workdir' | 'secrets'>,
  ) {}

  async fix(input: Parameters<JointFixer['fix']>[0]): Promise<void> {
    const secrets = Object.values(input.env).filter((v) => v.length >= 4);
    // The app starts and stops only through the app kit (the app lock).
    await installAppKit(input.jointDir).catch((err: unknown) =>
      log.warn('couldn’t copy the app kit', { error: String(err) }),
    );
    const prompt = fillPrompt(loadPrompt('joint-fix'), {
      jointDir: input.jointDir,
      repos: input.repos.map((x) => `- \`repos/${x.name}/\``).join('\n'),
      spec: input.spec,
      cases: input.failures.map(failureText).join('\n\n'),
    });
    await runAgent({
      prompt: redact(prompt, secrets),
      cwd: input.jointDir,
      provider: this.opts.provider ?? 'claude',
      ...(this.opts.model ? { model: this.opts.model } : {}),
      timeoutMs: this.opts.timeoutMs ?? JOINT_FIX_TIMEOUT_MS,
      allowTools: true,
      processGroup: true,
      signal: input.signal,
      secrets,
      extraEnv: input.env,
      ...(this.opts.home ? { home: this.opts.home } : {}),
      ...(this.opts.env ? { env: this.opts.env } : {}),
      ...aiWaitOptions(this.opts, 'joint_fixer'),
    });
  }
}

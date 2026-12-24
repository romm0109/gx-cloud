import { existsSync } from 'node:fs';
import { AiGaveUpError } from '../ai-unavailable.js';
import { join } from 'node:path';
import { redact } from '@graph-execution-cloud/shared';
import { z } from 'zod';
import type { EngineCaseResult, EngineTestCase, JointTester } from '../engine/types.js';
import { log } from '../log.js';
import { extractJson, fillPrompt, loadPrompt, runAgent } from './agent-cli.js';
import { installAppKit } from './app-kit.js';
import { type RealAgentOptions, aiWaitOptions } from './real-setup-agent.js';

/** The joint tester's budget: the apps must be installed and started, then every case run. */
export const JOINT_TEST_TIMEOUT_MS = 45 * 60_000;
const NOTE_MAX = 500;

export const JointTestReply = z.object({
  cases: z.array(
    z.object({
      id: z.string(),
      verdict: z.enum(['pass', 'fail', 'blocked']),
      evidence: z.string().optional(),
    }),
  ),
});

const shorten = (text: string) => {
  const t = text.trim().replace(/\s+/g, ' ');
  return t.length > NOTE_MAX ? `${t.slice(0, NOTE_MAX - 1)}…` : t;
};

const caseText = (c: EngineTestCase) =>
  [`### ${c.id}: ${c.title}`, '', 'Steps:', ...c.steps.map((s, i) => `${i + 1}. ${s}`), '', `Expected: ${c.expected}`].join('\n');

/** Every case `blocked` with `note`: what a tester that couldn't run reports. */
export const allBlocked = (cases: EngineTestCase[], note: string): EngineCaseResult[] =>
  cases.map((c) => ({ id: c.id, title: c.title, repoDir: c.repoDir, verdict: 'blocked', note }));

/**
 * The joint phase's live tester for a multi-repo run (PRD §7.4): the run's CLI, with tools, starts the
 * repos together in the joint folder and runs the joint cases, then replies with a verdict per
 * case. A crash, a timeout or a malformed reply leaves the cases `blocked`; it never throws.
 */
export class RealJointTester implements JointTester {
  constructor(private readonly opts: Omit<RealAgentOptions, 'workdir' | 'secrets'>) {}

  async test(input: Parameters<JointTester['test']>[0]): Promise<EngineCaseResult[]> {
    const secrets = Object.values(input.env).filter((v) => v.length >= 4);
    const r = (s: string) => redact(s, secrets);
    const repos = input.repos
      .map((x) => `- \`repos/${x.name}/\`${existsSync(join(input.jointDir, 'repos', x.name, 'TESTING.md')) ? ' (has a `TESTING.md`)' : ''}`)
      .join('\n');
    // The app starts and stops only through the app kit (the app lock).
    await installAppKit(input.jointDir).catch((err: unknown) =>
      log.warn('couldn’t copy the app kit', { error: String(err) }),
    );
    const prompt = fillPrompt(loadPrompt('joint-test'), {
      jointDir: input.jointDir,
      repos,
      spec: input.spec,
      cases: input.cases.map(caseText).join('\n\n'),
    });
    let text: string;
    try {
      text = await runAgent({
        prompt,
        cwd: input.jointDir,
        provider: this.opts.provider ?? 'claude',
        ...(this.opts.model ? { model: this.opts.model } : {}),
        timeoutMs: this.opts.timeoutMs ?? JOINT_TEST_TIMEOUT_MS,
        allowTools: true,
        processGroup: true,
        signal: input.signal,
        secrets,
        extraEnv: input.env,
        ...(this.opts.home ? { home: this.opts.home } : {}),
        ...(this.opts.env ? { env: this.opts.env } : {}),
        ...aiWaitOptions(this.opts, 'joint_tester'),
      });
    } catch (err) {
      // Gave up waiting for the AI provider: the slice stops (a resume builds it again).
      if (err instanceof AiGaveUpError) throw err;
      const why = r(err instanceof Error ? err.message : String(err));
      log.warn('the joint tester could not run', { why });
      return allBlocked(input.cases, shorten(`The joint tester couldn’t run: ${why}`));
    }
    let reply: z.infer<typeof JointTestReply>;
    try {
      reply = JointTestReply.parse(extractJson(text));
    } catch (err) {
      log.warn('the joint tester’s reply is malformed', { problem: r(String(err)) });
      return allBlocked(input.cases, 'The joint tester’s reply couldn’t be read');
    }
    const results = input.cases.map((c): EngineCaseResult => {
      const found = reply.cases.find((x) => x.id === c.id);
      const base = { id: c.id, title: c.title, repoDir: c.repoDir };
      if (!found) return { ...base, verdict: 'blocked', note: 'The joint tester didn’t check it' };
      const note = found.evidence?.trim() ? shorten(r(found.evidence)) : undefined;
      return { ...base, verdict: found.verdict, ...(note ? { note } : {}) };
    });
    log.info('the joint tester’s verdicts', { cases: results.map((x) => ({ id: x.id, verdict: x.verdict })) });
    return results;
  }
}

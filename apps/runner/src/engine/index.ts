import type { RunnerConfig } from '@graph-execution-cloud/contracts';
import {
  callFakeAnthropic,
  callFakeLlm,
  callsAnthropicWithKey,
  callsThroughRelay,
} from '../agents/fake-llm.js';
import { RealJointFixer } from '../agents/real-joint-fixer.js';
import { RealJointTester } from '../agents/real-joint-tester.js';
import type { RunnerEnv } from '../env.js';
import type { AiWait } from './ai-wait.js';
import { FakeEngine } from './fake-engine.js';
import { RealEngine } from './real-engine.js';
import type { EngineAdapter } from './types.js';

/**
 * The engine for `ENGINE`: the fake one, or the real one. The real engine loads the
 * `graph-execution` package only when it starts, and fails then if the package can't escalate.
 */
export function createEngine(
  env: Pick<RunnerEnv, 'ENGINE'> &
    Partial<Pick<RunnerEnv, 'GX_AGENT_HOME' | 'GX_RUN_TOKEN' | 'GX_AGENT_TOKEN'>>,
  config: Pick<RunnerConfig, 'provider' | 'strongModel' | 'lightModel'> &
    Partial<Pick<RunnerConfig, 'accessMode' | 'job' | 'gateway'>>,
  /** The sandbox's shared wait for the AI provider: the joint tester and fixer wait and retry with it. */
  aiWait?: () => AiWait | undefined,
): EngineAdapter {
  if (env.ENGINE !== 'real') {
    // Each task's agent calls its model through the gateway first: Claude through the relay in a
    // Claude subscription run's slice sandbox (R6), or with the run token as the key in API key
    // mode; Codex in API key mode. An unavailable AI fails the task (`AiUnavailableError`).
    const llm =
      config.accessMode && config.gateway
        ? {
            provider: config.provider,
            accessMode: config.accessMode,
            job: config.job ?? 'main',
            gateway: config.gateway,
          }
        : undefined;
    // The agents' token (the run token from an older server): the gateway's model routes take it.
    const token = env.GX_AGENT_TOKEN ?? env.GX_RUN_TOKEN;
    if (!token) return new FakeEngine();
    if (callsThroughRelay(llm) || callsAnthropicWithKey(llm))
      return new FakeEngine({
        llm: () => callFakeAnthropic(llm, token, { step: 'task_agent', withKey: true }),
      });
    if (llm?.provider === 'codex' && llm.accessMode === 'api_key' && llm.gateway.openaiBaseUrl)
      return new FakeEngine({ llm: () => callFakeLlm(llm, token) });
    return new FakeEngine();
  }
  return new RealEngine({
    // The engine's task agents run on the light model, our joint tester on the strong one.
    provider: config.provider,
    model: config.lightModel,
    jointTester: new RealJointTester({
      provider: config.provider,
      model: config.strongModel,
      ...(env.GX_AGENT_HOME ? { home: env.GX_AGENT_HOME } : {}),
      ...(aiWait ? { aiWait } : {}),
    }),
    jointFixer: new RealJointFixer({
      provider: config.provider,
      model: config.strongModel,
      ...(env.GX_AGENT_HOME ? { home: env.GX_AGENT_HOME } : {}),
      ...(aiWait ? { aiWait } : {}),
    }),
  });
}

import type { RunnerConfig } from '@graph-execution-cloud/contracts';
import type { AiWait } from '../engine/ai-wait.js';
import { agentToken, type RunnerEnv } from '../env.js';
import { retryWhileAiUnavailable } from './ai-retry.js';
import { FakeArbiter } from './fake-arbiter.js';
import { FakeDemoAgent } from './fake-demo-agent.js';
import { fakeResolver } from './fake-conflict-resolver.js';
import { AiUnavailableError, callFakeAnthropic, callFakeLlm } from './fake-llm.js';
import { FakePlanner } from './fake-planner.js';
import { FakeSetupAgent } from './fake-setup-agent.js';
import { RealArbiter } from './real-arbiter.js';
import { RealConflictResolver } from './real-conflict-resolver.js';
import { RealDemoAgent } from './real-demo-agent.js';
import { RealPlanner } from './real-planner.js';
import { RealSetupAgent, type RealAgentOptions } from './real-setup-agent.js';
import type { FakeScenario } from './scenario.js';
import type { Agents } from './types.js';

export interface RealAgentContext {
  workdir: string;
  /** The run's configuration as it is now (the setup phase can refresh it). */
  config: () => Pick<RunnerConfig, 'strongModel' | 'prd'> &
    Partial<Pick<RunnerConfig, 'provider' | 'gateway' | 'accessMode' | 'job'>>;
  /** The repos' current test secret values. */
  secrets: () => string[];
  /** The sandbox's shared wait for the AI provider (`aiWaitOf`): an unavailable AI waits and retries. */
  aiWait?: () => AiWait | undefined;
}

/**
 * A fake agent's gateway call that waits for the AI provider and calls again while it answers
 * 429, 529, 503, 502 or can't be reached (`AiUnavailableError`), as a real agent's CLI call does.
 */
function fakeCallWithAiWait(
  real: RealAgentContext | undefined,
  step: string,
  call: () => Promise<void>,
): Promise<void> {
  return retryWhileAiUnavailable(call, {
    aiWait: real?.aiWait?.(),
    step,
    secrets: real?.secrets() ?? [],
    candidate: (err) => err instanceof AiUnavailableError,
  });
}

/** The agents for this runner: the fakes with ENGINE=fake, the run's CLI (Claude Code or Codex) with ENGINE=real. */
export function createAgents(
  env: RunnerEnv,
  scenario: FakeScenario | null = null,
  real?: RealAgentContext,
): Agents {
  if (env.ENGINE !== 'real') {
    return {
      setup: new FakeSetupAgent(scenario),
      // The fake planner stands in for the run's LLM traffic through the gateway.
      planner: new FakePlanner(scenario, () =>
        fakeCallWithAiWait(real, 'planner', () => {
          const c = real?.config();
          return callFakeLlm(
            c?.provider && c.gateway
              ? { provider: c.provider, gateway: c.gateway }
              : undefined,
            agentToken(env),
          );
        }),
      ),
      arbiter: new FakeArbiter(scenario),
      conflictResolver: fakeResolver(scenario),
      demoAgent: relayedDemoAgent(new FakeDemoAgent(scenario, env.GX_GENERATION), () =>
        fakeCallWithAiWait(real, 'demo', () => {
          const c = real?.config();
          return callFakeAnthropic(
            c?.provider && c.gateway && c.accessMode
              ? {
                  provider: c.provider,
                  accessMode: c.accessMode,
                  job: c.job ?? 'main',
                  gateway: c.gateway,
                }
              : undefined,
            agentToken(env),
            { step: 'demo' },
          );
        }),
      ),
    };
  }
  if (!real) throw new Error('The real agents need the run’s configuration');
  const base: RealAgentOptions = {
    workdir: real.workdir,
    secrets: real.secrets,
    ...(env.GX_AGENT_HOME ? { home: env.GX_AGENT_HOME } : {}),
    ...(real.aiWait ? { aiWait: real.aiWait } : {}),
  };
  // Every agent of ours runs on the run's provider's CLI, with its strong model.
  const model = {
    provider: real.config().provider ?? 'claude',
    model: real.config().strongModel,
  };
  return {
    setup: new RealSetupAgent({ ...base, ...model }),
    planner: new RealPlanner({ ...base, ...model }),
    arbiter: new RealArbiter({
      ...base,
      ...model,
      prd: () => real.config().prd,
    }),
    conflictResolver: new RealConflictResolver({ ...base, ...model }),
    demoAgent: new RealDemoAgent({ ...base, ...model }),
  };
}

/**
 * The fake demo agent of a demo sandbox calls Claude once first, like a real one would: in a
 * Claude subscription run that goes through the login relay (R6); elsewhere `llm` does nothing.
 */
function relayedDemoAgent(agent: FakeDemoAgent, llm: () => Promise<void>): FakeDemoAgent {
  const record = agent.record.bind(agent);
  agent.record = async (...args) => {
    await llm();
    return record(...args);
  };
  return agent;
}

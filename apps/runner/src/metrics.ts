import {
  AGENT_ROLES,
  type AgentRole,
  type RunnerEvent,
} from '@graph-execution-cloud/contracts';
import { uuidv7 } from 'uuidv7';
import { setAgentUsageSink, type AgentCallReport } from './agents/agent-cli.js';
import type { RunnerContext } from './context.js';
import { log } from './log.js';

/**
 * Run metrics of our own agents (`docs/prd/eval-metrics.md` §2.1): each CLI call `runAgent`
 * makes becomes an `agent_usage` event in the normal batches. Recording never fails or holds up
 * the call: the sink only queues an event.
 */

const ROLES = new Set<string>(AGENT_ROLES);

/** The role of a `runAgent` step (`planner`, `conflict_resolver`, …); `other` for an unknown one. */
export const roleOfStep = (step: string): AgentRole =>
  ROLES.has(step) ? (step as AgentRole) : 'other';

/** The slice the sandbox works on now: its slice job's, or a Codex main sandbox's current step's. */
function currentSliceSeq(ctx: RunnerContext): number | undefined {
  const step = ctx.mainSteps?.current;
  return ctx.config.slice?.seq ?? step?.payload.sliceSeq;
}

/** The `agent_usage` event of one of our agents' CLI calls. */
export function agentUsageEvent(
  ctx: RunnerContext,
  r: AgentCallReport,
): Extract<RunnerEvent, { type: 'agent_usage' }> {
  const sliceSeq = currentSliceSeq(ctx);
  return {
    type: 'agent_usage',
    key: `runner:${uuidv7()}`,
    role: roleOfStep(r.step),
    source: 'runner',
    provider: r.provider,
    model: r.model,
    ...(sliceSeq !== undefined ? { sliceSeq } : {}),
    inputTokens: r.inputTokens,
    outputTokens: r.outputTokens,
    cacheReadTokens: r.cacheReadTokens,
    cacheWriteTokens: r.cacheWriteTokens,
    costUsd: r.costUsd,
    durationMs: Math.max(0, Math.round(r.durationMs)),
    turns: r.turns,
    ok: r.ok,
  };
}

/** Sends every agent CLI call's usage of this sandbox to the server. */
export function installAgentUsageSink(ctx: RunnerContext): void {
  setAgentUsageSink((r) => {
    try {
      ctx.api.emit(agentUsageEvent(ctx, r));
    } catch (err) {
      log.warn('could not queue an agent call’s usage', { error: String(err) });
    }
  });
}

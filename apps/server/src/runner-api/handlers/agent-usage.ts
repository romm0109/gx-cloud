import { agentCalls } from '@graph-execution-cloud/db';
import type { EventHandler } from './index.js';
import { metricLinks } from './metrics.js';

/**
 * One agent CLI call's token usage (run metrics, `docs/prd/eval-metrics.md`): an `agent_calls`
 * row, linked to its task, slice and repo when the run knows them (null otherwise; never
 * refused). The same key again is a no-op.
 */
export const agentUsage: EventHandler<'agent_usage'> = async (ctx, event) => {
  const links = await metricLinks(ctx, event);
  await ctx.tx
    .insert(agentCalls)
    .values({
      runId: ctx.run.id,
      sandboxId: ctx.sandbox.id,
      ...links,
      callKey: event.key,
      role: event.role,
      source: event.source,
      provider: event.provider,
      model: event.model,
      inputTokens: event.inputTokens,
      outputTokens: event.outputTokens,
      cacheReadTokens: event.cacheReadTokens,
      cacheWriteTokens: event.cacheWriteTokens,
      costUsd: event.costUsd,
      durationMs: event.durationMs,
      turns: event.turns,
      ok: event.ok,
      finishedAt: ctx.deps.clock.now(),
    })
    .onConflictDoNothing({ target: [agentCalls.runId, agentCalls.callKey] });
};

import type { AgentCallReport } from './agents/agent-cli.js';
import { agentUsageEvent, roleOfStep } from './metrics.js';
import { tempDir, testContext } from './test/helpers.js';

const report: AgentCallReport = {
  step: 'conflict_resolver',
  provider: 'codex',
  model: 'gpt-5.5',
  inputTokens: 1,
  outputTokens: 2,
  cacheReadTokens: 3,
  cacheWriteTokens: 0,
  costUsd: null,
  durationMs: 1234.6,
  turns: 1,
  isError: false,
  ok: true,
};

describe('roleOfStep', () => {
  it('keeps the known roles and maps anything else to other', () => {
    expect(roleOfStep('planner')).toBe('planner');
    expect(roleOfStep('joint_fixer')).toBe('joint_fixer');
    expect(roleOfStep('agent')).toBe('other');
  });
});

describe('agentUsageEvent', () => {
  it('is an agent_usage event of our own agents, with the slice sandbox’s slice', () => {
    const t = tempDir();
    try {
      const { ctx } = testContext({ workdir: t.dir, repos: [] });
      expect(agentUsageEvent(ctx, report)).toEqual({
        type: 'agent_usage',
        key: expect.stringMatching(/^runner:/),
        role: 'conflict_resolver',
        source: 'runner',
        provider: 'codex',
        model: 'gpt-5.5',
        inputTokens: 1,
        outputTokens: 2,
        cacheReadTokens: 3,
        cacheWriteTokens: 0,
        costUsd: null,
        durationMs: 1235,
        turns: 1,
        ok: true,
      });
      ctx.config = {
        ...ctx.config,
        slice: { seq: 4 } as NonNullable<typeof ctx.config.slice>,
      };
      expect(agentUsageEvent(ctx, report)).toMatchObject({ sliceSeq: 4 });
      // Two calls never share a key.
      expect(agentUsageEvent(ctx, report).key).not.toBe(
        agentUsageEvent(ctx, report).key,
      );
    } finally {
      t.cleanup();
    }
  });
});

import { AiGaveUpError } from '../ai-unavailable.js';
import { testAiWait } from '../test/ai-wait.js';
import { fakeClaude } from '../test/fake-claude.js';

const claude = vi.hoisted(() => ({
  fake: null as null | ReturnType<
    typeof import('../test/fake-claude.js').fakeClaude
  >,
}));
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  spawn: (...a: Parameters<ReturnType<typeof fakeClaude>['spawn']>) =>
    claude.fake!.spawn(...a),
}));

import {
  AgentCliError,
  runAgent,
  setAgentUsageSink,
  type AgentCallReport,
} from './agent-cli.js';

const T0 = Date.parse('2026-12-02T10:00:00Z');

/** Claude Code's JSON envelope of a failed call, saying `result`. */
const failed = (result: string) => ({
  raw: JSON.stringify({ type: 'result', subtype: 'success', is_error: true, result, session_id: 's' }),
  code: 1,
});
const rateLimited = () =>
  failed('API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"slow down"}}');

const opts = { provider: 'claude' as const, prompt: 'Plan it', cwd: '/work', timeoutMs: 5000 };

beforeEach(() => {
  claude.fake = fakeClaude();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

describe('runAgent with the AI wait', () => {
  it('waits while the provider answers 429, then runs the same call again and returns its answer', async () => {
    const ai = testAiWait({ now: T0 });
    claude.fake!.replies.push(rateLimited(), rateLimited(), 'the plan');
    expect(await runAgent({ ...opts, aiWait: ai.wait, step: 'planner' })).toBe('the plan');
    expect(claude.fake!.calls).toHaveLength(3);
    // The same prompt each time.
    expect(new Set(claude.fake!.calls.map((c) => c.stdin || c.args.join(' '))).size).toBe(1);
    expect(ai.events).toEqual([
      { type: 'ai_waiting', status: 429, step: 'planner' },
      { type: 'ai_resumed' },
      { type: 'ai_waiting', status: 429, step: 'planner' },
      { type: 'ai_resumed' },
    ]);
  });

  it('emits ai_waiting once for one outage, while the probe still fails', async () => {
    const ai = testAiWait({ now: T0, answers: [{ ok: false, status: 429 }] });
    claude.fake!.replies.push(rateLimited(), 'done');
    expect(await runAgent({ ...opts, aiWait: ai.wait, step: 'setup' })).toBe('done');
    expect(ai.events).toEqual([
      { type: 'ai_waiting', status: 429, step: 'setup' },
      { type: 'ai_resumed' },
    ]);
    expect(ai.sleeps).toEqual([5_000, 10_000]);
  });

  it('gives up with an AiGaveUpError when the usage limit resets over 6 h away (ai_unavailable sent)', async () => {
    const ai = testAiWait({ now: T0 });
    const reset = Math.floor((T0 + 7 * 3_600_000) / 1000);
    claude.fake!.replies.push(failed(`Claude AI usage limit reached|${reset}`));
    const err = await runAgent({ ...opts, aiWait: ai.wait, step: 'planner' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AiGaveUpError);
    expect((err as AiGaveUpError).step).toBe('planner');
    expect((err as Error).message).toContain('usage limit reached');
    expect(ai.events).toEqual([
      { type: 'ai_waiting', step: 'planner' },
      { type: 'ai_unavailable', waitedMs: 0 },
    ]);
    expect(claude.fake!.calls).toHaveLength(1);
  });

  it('throws a 401 at once', async () => {
    const ai = testAiWait({ now: T0 });
    claude.fake!.replies.push(failed('API Error: 401 {"type":"authentication_error"}'));
    await expect(runAgent({ ...opts, aiWait: ai.wait })).rejects.toThrow(AgentCliError);
    expect(claude.fake!.calls).toHaveLength(1);
    expect(ai.events).toEqual([]);
  });

  it('throws a timeout at once', async () => {
    const ai = testAiWait({ now: T0 });
    claude.fake!.replies.push({ hang: true });
    await expect(runAgent({ ...opts, timeoutMs: 50, aiWait: ai.wait })).rejects.toThrow(/timed out/);
    expect(claude.fake!.calls).toHaveLength(1);
    expect(ai.events).toEqual([]);
  });

  it('throws a 429 at once without an AI wait (today’s behaviour)', async () => {
    claude.fake!.replies.push(rateLimited(), 'never');
    await expect(runAgent(opts)).rejects.toThrow(/429/);
    expect(claude.fake!.calls).toHaveLength(1);
  });
});

describe('runAgent usage sink', () => {
  afterEach(() => setAgentUsageSink(null));

  const withUsage = (over: Record<string, unknown> = {}) => ({
    raw: JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      result: 'the plan',
      session_id: 's',
      total_cost_usd: 0.25,
      num_turns: 3,
      usage: {
        input_tokens: 40,
        cache_read_input_tokens: 1000,
        cache_creation_input_tokens: 200,
        output_tokens: 300,
      },
      ...over,
    }),
    code: 0,
  });

  it('reports each CLI call’s usage with its step, provider and model', async () => {
    const reports: AgentCallReport[] = [];
    setAgentUsageSink((r) => reports.push(r));
    claude.fake!.replies.push(withUsage());
    await expect(
      runAgent({ ...opts, model: 'claude-opus-5-5', step: 'planner' }),
    ).resolves.toBe('the plan');
    expect(reports).toEqual([
      expect.objectContaining({
        step: 'planner',
        provider: 'claude',
        model: 'claude-opus-5-5',
        inputTokens: 40,
        outputTokens: 300,
        cacheReadTokens: 1000,
        cacheWriteTokens: 200,
        costUsd: 0.25,
        turns: 3,
        ok: true,
      }),
    ]);
    expect(reports[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('reports a failed call that printed its usage, not ok, and still throws', async () => {
    const reports: AgentCallReport[] = [];
    setAgentUsageSink((r) => reports.push(r));
    claude.fake!.replies.push({
      ...withUsage({ is_error: true, result: 'API Error: 400 bad request' }),
      code: 1,
    });
    await expect(runAgent({ ...opts, step: 'arbiter' })).rejects.toThrow(
      AgentCliError,
    );
    expect(reports).toEqual([
      expect.objectContaining({ step: 'arbiter', ok: false, outputTokens: 300 }),
    ]);
  });

  it('reports nothing when the CLI printed no usage', async () => {
    const reports: AgentCallReport[] = [];
    setAgentUsageSink((r) => reports.push(r));
    claude.fake!.replies.push('plain envelope without usage');
    await runAgent({ ...opts, step: 'setup' });
    expect(reports).toEqual([]);
  });

  it('a sink that throws never fails the call', async () => {
    setAgentUsageSink(() => {
      throw new Error('queue full');
    });
    claude.fake!.replies.push(withUsage());
    await expect(runAgent({ ...opts, step: 'demo' })).resolves.toBe('the plan');
  });
});

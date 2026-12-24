import {
  addUsage,
  parseAgentUsageLine,
  usageOfClaudeResult,
  usageOfCodexOutput,
} from './usage.js';

/** A Claude Code `result` object as `-p --output-format json|stream-json` prints it. */
const claudeResult = (over: Record<string, unknown> = {}) => ({
  type: 'result',
  subtype: 'success',
  is_error: false,
  duration_ms: 12_345,
  num_turns: 7,
  result: 'done',
  session_id: 's',
  total_cost_usd: 0.4321,
  usage: {
    input_tokens: 120,
    cache_creation_input_tokens: 3000,
    cache_read_input_tokens: 45_000,
    output_tokens: 900,
  },
  modelUsage: {
    'claude-haiku-5-5': { inputTokens: 10, outputTokens: 20 },
    'claude-opus-5-5': { inputTokens: 110, outputTokens: 880 },
  },
  ...over,
});

describe('usageOfClaudeResult', () => {
  it('reads tokens, cost, duration, turns and the main model', () => {
    expect(usageOfClaudeResult(claudeResult())).toEqual({
      inputTokens: 120,
      outputTokens: 900,
      cacheReadTokens: 45_000,
      cacheWriteTokens: 3000,
      costUsd: 0.4321,
      durationMs: 12_345,
      turns: 7,
      model: 'claude-opus-5-5',
      isError: false,
    });
  });

  it('marks an error result and tolerates missing fields', () => {
    const u = usageOfClaudeResult({
      type: 'result',
      is_error: true,
      usage: { output_tokens: 5 },
    });
    expect(u).toMatchObject({
      inputTokens: 0,
      outputTokens: 5,
      costUsd: null,
      durationMs: null,
      turns: null,
      model: null,
      isError: true,
    });
  });

  it('is null for anything that is not a result with usage', () => {
    expect(usageOfClaudeResult({ type: 'assistant' })).toBeNull();
    expect(usageOfClaudeResult({ type: 'result' })).toBeNull();
    expect(usageOfClaudeResult('x')).toBeNull();
  });
});

describe('parseAgentUsageLine', () => {
  it('reads a Claude result line', () => {
    expect(parseAgentUsageLine(JSON.stringify(claudeResult()))).toMatchObject({
      outputTokens: 900,
    });
  });

  it('reads a Codex turn.completed line, input without the cached part', () => {
    const line = JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 50 },
    });
    expect(parseAgentUsageLine(line)).toEqual({
      inputTokens: 200,
      outputTokens: 50,
      cacheReadTokens: 800,
      cacheWriteTokens: 0,
      costUsd: null,
      durationMs: null,
      turns: 1,
      model: null,
      isError: false,
    });
  });

  it('ignores other lines, broken JSON and negative or odd numbers', () => {
    expect(parseAgentUsageLine('Running pnpm test')).toBeNull();
    expect(parseAgentUsageLine('{"type":"result","usage":')).toBeNull();
    expect(
      parseAgentUsageLine(JSON.stringify({ type: 'item.completed', usage: {} })),
    ).toBeNull();
    expect(
      parseAgentUsageLine(
        JSON.stringify({
          type: 'turn.completed',
          usage: { input_tokens: -3, output_tokens: 'x' },
        }),
      ),
    ).toMatchObject({ inputTokens: 0, outputTokens: 0 });
  });
});

describe('usageOfCodexOutput', () => {
  it('sums every turn of a codex exec --json output', () => {
    const out = [
      '{"type":"thread.started","thread_id":"t"}',
      '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":4,"output_tokens":3}}',
      'not json',
      '{"type":"turn.completed","usage":{"input_tokens":20,"output_tokens":7}}',
    ].join('\n');
    expect(usageOfCodexOutput(out)).toMatchObject({
      inputTokens: 26,
      cacheReadTokens: 4,
      outputTokens: 10,
      turns: 2,
    });
    expect(usageOfCodexOutput('{"type":"turn.started"}')).toBeNull();
  });
});

describe('addUsage', () => {
  it('keeps null costs null and adds known ones', () => {
    const a = usageOfClaudeResult(claudeResult())!;
    const b = { ...a, costUsd: null, durationMs: null };
    expect(addUsage(b, b).costUsd).toBeNull();
    expect(addUsage(a, b).costUsd).toBeCloseTo(0.4321);
  });
});

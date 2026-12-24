import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { classifyAiFailure } from './ai-unavailable.js';

const dir = join(import.meta.dirname, 'agents', '__fixtures__', 'ai-unavailable');
const read = (name: string) => readFileSync(join(dir, name), 'utf8');
const NOW = new Date('2026-12-02T10:00:00Z');

describe('classifyAiFailure', () => {
  // Every fixture, with the status it carries (null: none) and whether a reset time parses.
  const unavailable: Record<string, { status: number | null; reset?: string }> = {
    'claude-api-429.txt': { status: 429 },
    'claude-api-529.txt': { status: 529 },
    'claude-api-503.txt': { status: 503 },
    'gateway-502.txt': { status: 502 },
    'codex-503.txt': { status: 503 },
    'econnrefused.txt': { status: null },
    'econnreset.txt': { status: null },
    'etimedout.txt': { status: null },
    'socket-hang-up.txt': { status: null },
    'fetch-failed.txt': { status: null },
    'claude-usage-limit-unix.txt': { status: null, reset: '2026-12-03T14:00:00.000Z' },
    // 3pm in Berlin (UTC+1 in December).
    'claude-hit-your-limit.txt': { status: null, reset: '2026-12-02T14:00:00.000Z' },
    'claude-usage-limit-reached.txt': { status: null, reset: '2026-12-02T15:00:00.000Z' },
    'claude-usage-limit-text.txt': { status: null },
    'codex-hit-usage-limit.txt': { status: null },
    'codex-usage-limit-reached.txt': { status: null, reset: '2026-12-02T11:30:00.000Z' },
    'codex-rate-limit-exceeded.txt': { status: null },
    'relay-unavailable.txt': { status: 503 },
    // What the installed Claude Code CLI prints on a 429 and a 529.
    'claude-real-429.txt': { status: 429 },
    'claude-real-529.txt': { status: 529 },
    'claude-real-529-rejected.txt': { status: 529 },
  };

  it('covers every fixture file', () => {
    const files = readdirSync(dir).filter((f) => f.endsWith('.txt'));
    expect(files.sort()).toEqual(Object.keys(unavailable).sort());
  });

  for (const [file, want] of Object.entries(unavailable)) {
    it(`${file} is unavailable`, () => {
      const got = classifyAiFailure(read(file), NOW);
      expect(got.unavailable).toBe(true);
      if (!got.unavailable) return;
      expect(got.status ?? null).toBe(want.status);
      expect(got.resetsAt?.toISOString()).toBe(want.reset);
    });
  }

  for (const file of readdirSync(join(dir, 'negatives'))) {
    it(`negatives/${file} is not unavailable`, () => {
      expect(classifyAiFailure(read(join('negatives', file)), NOW)).toEqual({
        unavailable: false,
      });
    });
  }

  it('reads the status from the provider’s words only', () => {
    for (const text of [
      'API Error: 429',
      '{"type":"error","error":{"type":"rate_limit_error","message":"x"}}',
      'Anthropic request failed with status 529',
      "The gateway's OpenAI route answered 503",
      'api.openai.com: HTTP/1.1 502 Bad Gateway',
      'API Error: Request rejected (429) · You have reached your usage limit.',
    ])
      expect(classifyAiFailure(text, NOW).unavailable).toBe(true);
    for (const text of [
      'Error at src/app.ts:429:10',
      'Server listening on 127.0.0.1:5030',
      'expected 3 items, found 503',
      'Tests: 502 passed',
      // The agents' own tool output: a test, a build, the app's server.
      'request failed with status 529',
      'HTTP/1.1 502 Bad Gateway',
      'Error: connect ECONNREFUSED 127.0.0.1:5432',
      'TypeError: fetch failed',
      'API Error: 400 at line 503',
    ])
      expect(classifyAiFailure(text, NOW)).toEqual({ unavailable: false });
  });

  it('reads resetsAt from |<unix>, resets_in_seconds and retry-after', () => {
    const at = (t: string) => {
      const c = classifyAiFailure(t, NOW);
      return c.unavailable ? c.resetsAt?.toISOString() : 'available';
    };
    expect(at('Claude AI usage limit reached|1764684000')).toBe('2025-12-02T14:00:00.000Z');
    expect(at('{"type":"usage_limit_reached","resets_in_seconds":60}')).toBe(
      '2026-12-02T10:01:00.000Z',
    );
    expect(at('API Error: 429 retry-after: 120')).toBe('2026-12-02T10:02:00.000Z');
    expect(at('API Error: 429')).toBeUndefined();
  });

  it('reads resets 3pm, 3:30pm and 15:00 (Europe/Berlin); a time already past means tomorrow', () => {
    const at = (t: string, now = NOW) => {
      const c = classifyAiFailure(t, now);
      return c.unavailable ? c.resetsAt?.toISOString() : 'available';
    };
    expect(at('usage limit reached · resets 3pm')).toBe('2026-12-02T15:00:00.000Z');
    expect(at('usage limit reached · resets 3:30pm')).toBe('2026-12-02T15:30:00.000Z');
    expect(at('limit reached ∙ resets 15:00 (Europe/Berlin)')).toBe('2026-12-02T14:00:00.000Z');
    // Summer time: Berlin is UTC+2.
    expect(at('limit reached ∙ resets 15:00 (Europe/Berlin)', new Date('2026-07-01T08:00:00Z'))).toBe(
      '2026-07-01T13:00:00.000Z',
    );
    // 9am UTC is past at 10:00 UTC: tomorrow.
    expect(at('usage limit reached · resets 9am')).toBe('2026-12-03T09:00:00.000Z');
    // 12am is midnight, 12pm noon.
    expect(at('usage limit reached · resets 12am')).toBe('2026-12-03T00:00:00.000Z');
    expect(at('usage limit reached · resets 12pm')).toBe('2026-12-02T12:00:00.000Z');
    // An unknown zone falls back to UTC; a phrase without a time is no reset.
    expect(at('usage limit reached · resets 3pm (Mars/Olympus)')).toBe('2026-12-02T15:00:00.000Z');
    expect(at('usage limit reached · resets soon')).toBeUndefined();
  });

  it('reads Codex’s try again in 2 days 3 hours / at 3:45 PM and Claude Code’s will reset at 3pm', () => {
    const at = (t: string) => {
      const c = classifyAiFailure(t, NOW);
      return c.unavailable ? c.resetsAt?.toISOString() : 'available';
    };
    const codex = "You've hit your usage limit. Upgrade to Pro (https://openai.com/chatgpt/pricing) or try again";
    expect(at(`${codex} in 2 days 3 hours 4 minutes.`)).toBe('2026-12-04T13:04:00.000Z');
    expect(at(`${codex} in 1 hour and 30 minutes.`)).toBe('2026-12-02T11:30:00.000Z');
    expect(at(`${codex} in 45m.`)).toBe('2026-12-02T10:45:00.000Z');
    expect(at(`${codex} at 3:45 PM.`)).toBe('2026-12-02T15:45:00.000Z');
    expect(at(`${codex} later.`)).toBeUndefined();
    expect(at('Claude usage limit reached. Your limit will reset at 3pm (Europe/Berlin).')).toBe(
      '2026-12-02T14:00:00.000Z',
    );
  });
});

import { resetFromHeaders } from './ai-reset.js';

const now = new Date('2026-12-02T10:00:00.000Z');
const plus = (ms: number) => new Date(now.getTime() + ms);

describe('resetFromHeaders', () => {
  it('reads anthropic-ratelimit-unified-reset as unix seconds first', () => {
    expect(
      resetFromHeaders(
        { 'anthropic-ratelimit-unified-reset': String(now.getTime() / 1000 + 90), 'retry-after': '5' },
        now,
      ),
    ).toEqual(plus(90_000));
  });

  it('reads retry-after as seconds from now, or an HTTP date', () => {
    expect(resetFromHeaders({ 'retry-after': '120' }, now)).toEqual(plus(120_000));
    expect(resetFromHeaders({ 'retry-after': 'Wed, 02 Dec 2026 11:00:00 GMT' }, now)).toEqual(
      plus(3_600_000),
    );
  });

  it('reads OpenAI durations and seconds', () => {
    const at = (v: string) => resetFromHeaders({ 'x-ratelimit-reset-requests': v }, now);
    expect(at('1s')).toEqual(plus(1000));
    expect(at('6m0s')).toEqual(plus(360_000));
    expect(at('1h2m3s')).toEqual(plus(3_723_000));
    expect(at('250ms')).toEqual(plus(250));
    expect(at('2.5')).toEqual(plus(2500));
    expect(at('soon')).toBeNull();
  });

  it('is null without a readable header', () => {
    expect(resetFromHeaders({}, now)).toBeNull();
    expect(resetFromHeaders({ 'retry-after': '' }, now)).toBeNull();
    expect(resetFromHeaders({ 'retry-after': 'garbage' }, now)).toBeNull();
  });
});

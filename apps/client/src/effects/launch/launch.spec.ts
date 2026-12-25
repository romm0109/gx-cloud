import { describe, expect, it } from 'vitest';
import { isSkip } from './launch';

const key = (k?: string, isTrusted = true) => ({
  type: 'keydown',
  isTrusted,
  key: k,
});

describe('isSkip', () => {
  it('skips on a real key or a new press', () => {
    expect(isSkip(key('Escape'), 100)).toBe(true);
    expect(isSkip({ type: 'pointerdown', isTrusted: true }, 900)).toBe(true);
  });

  it('plays on when the browser or a password manager fills in the log in form', () => {
    expect(isSkip(key(undefined), 1200)).toBe(false);
    expect(isSkip(key('Unidentified'), 1200)).toBe(false);
    expect(isSkip(key('a', false), 1200)).toBe(false);
  });

  it('plays on through the second press of a double click', () => {
    expect(isSkip({ type: 'pointerdown', isTrusted: true }, 200)).toBe(false);
  });
});

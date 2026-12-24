import { redact } from './redact.js';

describe('redact', () => {
  it('replaces every occurrence of each secret', () => {
    expect(redact('key=abcd1234 again abcd1234', ['abcd1234'])).toBe(
      'key=•••• again ••••',
    );
  });

  it('ignores secrets shorter than 4 characters', () => {
    expect(redact('a cat sat', ['a', 'at', 'cat'])).toBe('a cat sat');
  });

  it('replaces the longest secret first', () => {
    expect(redact('token=secret-long', ['secret', 'secret-long'])).toBe(
      'token=••••',
    );
  });

  it('escapes regex characters', () => {
    expect(redact('p.a*s+s and pxas', ['p.a*s+s'])).toBe('•••• and pxas');
  });

  it('returns the text unchanged without secrets', () => {
    expect(redact('hello', [])).toBe('hello');
  });
});

import { refuseNul } from './validate.js';

describe('refuseNul', () => {
  it('accepts any other text, and bytes', () => {
    for (const value of [
      undefined,
      null,
      7,
      'tab\t newline\n \\u0000 שלום 🙂',
      { a: ['b', { c: null }] },
      Buffer.from([0, 1]),
    ])
      expect(() => refuseNul(value)).not.toThrow();
  });

  it('names the field', () => {
    expect(() => refuseNul({ a: [{ b: 'x\0' }] })).toThrow(/^a\.0\.b contains/);
    expect(() => refuseNul('\0')).toThrow(/^The text contains/);
  });

  it('survives deep nesting', () => {
    let deep: unknown = 'x\0';
    for (let i = 0; i < 20_000; i++) deep = [deep];
    expect(() => refuseNul(deep)).toThrow(/NUL/);
  });
});

import { describe, expect, it } from 'vitest';
import { konamiStep } from './eggs';

const type = (keys: string) =>
  keys
    .split(' ')
    .reduce(
      (at, k) =>
        konamiStep(
          at,
          { U: 'ArrowUp', D: 'ArrowDown', L: 'ArrowLeft', R: 'ArrowRight' }[
            k
          ] ?? k,
        ),
      0,
    );

describe('konamiStep', () => {
  it('counts the whole code, in either case', () => {
    expect(type('U U D D L R L R b a')).toBe(10);
    expect(type('U U D D L R L R B A')).toBe(10);
  });

  it('forgives an extra Up at the start, and starts over on a wrong key', () => {
    expect(type('U U U D D L R L R b a')).toBe(10);
    expect(type('U U D D L R x')).toBe(0);
    expect(type('U U D U')).toBe(1);
  });
});

import { describe, expect, it } from 'vitest';
import { sectionInView } from './sectionInView';

// A 2000px page in an 800px window; the last two sections are short.
const PAGE = [100, 900, 1700, 1850];
const at = (y: number) =>
  sectionInView(
    PAGE.map((top) => top - y),
    { viewport: 800, left: 2000 - 800 - y },
  );

describe('sectionInView', () => {
  it('starts on the first section and ends on the last', () => {
    expect(at(0)).toBe(0);
    expect(at(1200)).toBe(3);
  });

  it('gives every section its turn, in order', () => {
    const seen = Array.from({ length: 121 }, (_, i) => at(i * 10));
    expect([...new Set(seen)]).toEqual([0, 1, 2, 3]);
  });
});

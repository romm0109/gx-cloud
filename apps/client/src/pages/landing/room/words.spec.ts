import { describe, expect, it } from 'vitest';
import { ANSWERS, editWord } from './words';

const key = (k: string, over: object = {}) => ({
  key: k,
  ctrlKey: false,
  metaKey: false,
  altKey: false,
  target: document.body,
  ...over,
});

describe('editWord', () => {
  it('adds characters, removes them, and clears on Escape', () => {
    expect(editWord('h', key('i'))).toBe('hi');
    expect(editWord('hi', key('Backspace'))).toBe('h');
    expect(editWord('hi', key('Escape'))).toBe('');
  });

  it('takes a space only inside a word, so it still scrolls and presses buttons', () => {
    expect(editWord('', key(' '))).toBeNull();
    expect(
      editWord('ship', key(' ', { target: document.createElement('button') })),
    ).toBeNull();
    expect(editWord('ship', key(' '))).toBe('ship ');
  });

  it('leaves shortcuts, named keys and text fields alone', () => {
    expect(editWord('', key('c', { metaKey: true }))).toBeNull();
    expect(editWord('', key('ArrowRight'))).toBeNull();
    expect(
      editWord('', key('a', { target: document.createElement('input') })),
    ).toBeNull();
  });

  it('stops at 14 characters, and every answer fits', () => {
    expect(editWord('x'.repeat(14), key('y'))).toBe('x'.repeat(14));
    for (const answer of Object.values(ANSWERS))
      expect(answer.length).toBeLessThanOrEqual(14);
  });
});

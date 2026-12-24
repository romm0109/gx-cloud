import { afterEach, describe, expect, it, vi } from 'vitest';
import { captureScroll, restoreScroll } from './continuity';

function build(tops: Record<string, number>) {
  document.body.innerHTML =
    '<main id="main">' +
    Object.keys(tops)
      .map((id) => `<section id="${id}"></section>`)
      .join('') +
    '</main>';
  for (const [id, top] of Object.entries(tops)) {
    const el = document.getElementById(id)!;
    el.getBoundingClientRect = () => ({ top }) as DOMRect;
    el.scrollIntoView = vi.fn();
  }
  const root = document.documentElement;
  Object.defineProperty(root, 'scrollHeight', { value: 2000, configurable: true });
  Object.defineProperty(document, 'scrollingElement', { value: root, configurable: true });
  root.scrollTop = 500;
}

afterEach(() => {
  document.body.innerHTML = '';
  document.documentElement.scrollTop = 0;
});

describe('scroll continuity', () => {
  it('saves the fraction and the first section in view', () => {
    build({ above: -300, first: 40, second: 400 });
    expect(captureScroll()).toEqual({ fraction: 0.25, anchorId: 'first' });
  });

  it('restores by scrolling the anchor into view', () => {
    build({ a: 10 });
    restoreScroll({ fraction: 0.5, anchorId: 'a' });
    expect(document.getElementById('a')!.scrollIntoView).toHaveBeenCalledWith({ block: 'start' });
  });

  it('falls back to the fraction when the anchor is gone', () => {
    build({ a: 10 });
    restoreScroll({ fraction: 0.5, anchorId: 'missing' });
    expect(document.documentElement.scrollTop).toBe(1000);
  });
});

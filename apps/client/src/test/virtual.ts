import { vi } from 'vitest';

/** The height jsdom reports for the transcript's scroll container, and for every other element. */
export const LOG_HEIGHT = 400;
export const ROW_HEIGHT = 28;

/**
 * jsdom has no layout, so `@tanstack/react-virtual` would see a 0px viewport and render
 * nothing. This gives the `role="log"` container a fixed height and every other element a
 * fixed row height. Call it in `beforeEach`; `vi.unstubAllGlobals()` is not needed.
 */
export function stubVirtualLayout() {
  const heightOf = (el: Element) =>
    el.getAttribute('role') === 'log' ? LOG_HEIGHT : ROW_HEIGHT;
  const rect = (el: Element) => ({
    x: 0,
    y: 0,
    top: 0,
    left: 0,
    right: 600,
    bottom: heightOf(el),
    width: 600,
    height: heightOf(el),
    toJSON: () => ({}),
  });
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
    function (this: HTMLElement) {
      return rect(this) as DOMRect;
    },
  );
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      return heightOf(this);
    },
  );
  vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(600);
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(
    function (this: HTMLElement) {
      return heightOf(this);
    },
  );
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
}

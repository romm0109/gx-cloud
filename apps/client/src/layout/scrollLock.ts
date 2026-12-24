import { useLayoutEffect } from 'react';

let locks = 0;
let undo = () => {};

/**
 * Stops the page from scrolling while `on`. The space the scrollbar took is kept as padding, so
 * nothing behind a dialog moves or gets wider. Locks can overlap: the last one to go frees the page.
 */
export function useScrollLock(on = true) {
  useLayoutEffect(() => {
    if (!on) return;
    if (locks++ === 0) {
      const { style } = document.body;
      const { overflow, paddingRight } = style;
      const bar = window.innerWidth - document.documentElement.clientWidth;
      style.overflow = 'hidden';
      // Only a real scrollbar is worth keeping space for; jsdom reports a client width of 0.
      if (bar > 0 && bar < 40) style.paddingRight = `${bar}px`;
      undo = () => {
        style.overflow = overflow;
        style.paddingRight = paddingRight;
      };
    }
    return () => {
      if (--locks === 0) undo();
    };
  }, [on]);
}

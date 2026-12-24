import { useEffect, useLayoutEffect, useRef } from 'react';
import { DESKTOP_QUERY, PHONE_QUERY, RAIL_QUERY } from './breakpoints';
import type { LayoutMode } from './useLayoutMode';

/** Fired on `window` when the layout mode is about to change; sheets and popovers close on it. */
export const LAYOUT_CHANGE_EVENT = 'gx:layoutchange';

export interface ScrollSnapshot {
  /** scrollTop / scrollHeight */
  fraction: number;
  /** id of the first section in view inside `main`, if any */
  anchorId: string | null;
}

function scroller(doc: Document): HTMLElement {
  return (doc.scrollingElement as HTMLElement | null) ?? doc.documentElement;
}

export function captureScroll(doc: Document = document): ScrollSnapshot {
  const el = scroller(doc);
  const height = el.scrollHeight || 1;
  const view = doc.defaultView?.innerHeight ?? el.clientHeight;
  let anchorId: string | null = null;
  const main = doc.getElementById('main');
  if (main) {
    for (const node of main.querySelectorAll<HTMLElement>('[id], [data-section]')) {
      const id = node.id || node.dataset.section;
      if (!id) continue;
      const top = node.getBoundingClientRect().top;
      if (top >= 0 && top < view) {
        anchorId = id;
        break;
      }
    }
  }
  return { fraction: el.scrollTop / height, anchorId };
}

export function restoreScroll(snap: ScrollSnapshot, doc: Document = document) {
  const main = doc.getElementById('main');
  let target: HTMLElement | null = null;
  if (snap.anchorId && main) {
    for (const node of main.querySelectorAll<HTMLElement>('[id], [data-section]')) {
      if ((node.id || node.dataset.section) === snap.anchorId) {
        target = node;
        break;
      }
    }
  }
  if (target) {
    target.scrollIntoView({ block: 'start' });
    return;
  }
  const el = scroller(doc);
  el.scrollTop = snap.fraction * el.scrollHeight;
}

/** Keeps the reading position across layout-mode changes. Call once, from AppShell. */
export function useScrollContinuity(mode: LayoutMode) {
  const saved = useRef<ScrollSnapshot>({ fraction: 0, anchorId: null });
  const lastMode = useRef(mode);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const record = () => {
      saved.current = captureScroll();
    };
    const onScroll = () => {
      clearTimeout(timer);
      timer = setTimeout(record, 100);
    };
    const onMedia = () => {
      clearTimeout(timer);
      record();
      window.dispatchEvent(new Event(LAYOUT_CHANGE_EVENT));
    };
    record();
    window.addEventListener('scroll', onScroll, { passive: true });
    const lists =
      typeof window.matchMedia === 'function'
        ? [PHONE_QUERY, RAIL_QUERY, DESKTOP_QUERY].map((q) => window.matchMedia(q))
        : [];
    lists.forEach((l) => l.addEventListener?.('change', onMedia));
    return () => {
      clearTimeout(timer);
      window.removeEventListener('scroll', onScroll);
      lists.forEach((l) => l.removeEventListener?.('change', onMedia));
    };
  }, []);

  useLayoutEffect(() => {
    if (lastMode.current === mode) return;
    lastMode.current = mode;
    restoreScroll(saved.current);
  }, [mode]);
}

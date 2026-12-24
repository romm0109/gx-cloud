import { useEffect, useSyncExternalStore } from 'react';
import {
  DESKTOP_QUERY,
  PHONE_QUERY,
  RAIL_QUERY,
  TWO_COLUMN_QUERY,
} from './breakpoints';
import { sideStripNow } from './sideStrip';

export type LayoutMode = 'phone' | 'rail' | 'desktop';

function matches(query: string): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia(query).matches
  );
}

function hasMatchMedia(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function';
}

/** The current layout mode; `'desktop'` where matchMedia is missing. Also mirrors it to `data-layout`. */
export function layoutModeNow(): LayoutMode {
  let mode: LayoutMode = 'desktop';
  if (hasMatchMedia()) {
    if (matches(PHONE_QUERY)) mode = 'phone';
    else if (matches(RAIL_QUERY)) mode = 'rail';
  }
  if (typeof document !== 'undefined')
    document.documentElement.dataset.layout = mode;
  return mode;
}

function subscribeTo(queries: string[]) {
  return (onChange: () => void) => {
    if (!hasMatchMedia()) return () => undefined;
    const lists = queries.map((q) => window.matchMedia(q));
    lists.forEach((l) => l.addEventListener?.('change', onChange));
    return () =>
      lists.forEach((l) => l.removeEventListener?.('change', onChange));
  };
}

const subscribeQueries = subscribeTo([PHONE_QUERY, RAIL_QUERY, DESKTOP_QUERY]);
/**
 * Media-query changes plus resizes: a folding phone can miss the query's change
 * event (the closed Duo kept the desktop bar), and a resize re-reads the mode.
 */
function subscribeMode(onChange: () => void) {
  const offQueries = subscribeQueries(onChange);
  const offResize = subscribeResize(onChange);
  return () => {
    offQueries();
    offResize();
  };
}
const subscribeTwoColumn = subscribeTo([TWO_COLUMN_QUERY]);

export function useLayoutMode(): LayoutMode {
  const mode = useSyncExternalStore(
    subscribeMode,
    layoutModeNow,
    () => 'desktop' as LayoutMode,
  );
  useEffect(() => {
    document.documentElement.dataset.layout = mode;
  }, [mode]);
  return mode;
}

/**
 * True only in rail mode when the content (viewport minus the rail) is at least 840 px wide.
 * Mirrors the result to `data-columns` on <html> so CSS needs no width query for it.
 */
export function useTwoColumn(): boolean {
  const two = useSyncExternalStore(
    subscribeTwoColumn,
    () => layoutModeNow() === 'rail' && matches(TWO_COLUMN_QUERY),
    () => false,
  );
  useEffect(() => {
    document.documentElement.dataset.columns = two ? 'two' : 'one';
  }, [two]);
  return two;
}

function subscribeResize(onChange: () => void) {
  if (typeof window === 'undefined') return () => undefined;
  window.addEventListener('resize', onChange);
  window.addEventListener('orientationchange', onChange);
  return () => {
    window.removeEventListener('resize', onChange);
    window.removeEventListener('orientationchange', onChange);
  };
}

/**
 * True when the navigation is a side rail: rail mode, or a phone with a side
 * status strip (the closed iPhone Duo), where the rail sits along the strip
 * instead of a top bar and tab bar. Pages keep their phone layout.
 * Mirrors the result to `data-nav` on <html>.
 */
export function railNavNow(): boolean {
  const mode = layoutModeNow();
  const strip = sideStripNow();
  const rail = mode === 'rail' || (mode === 'phone' && strip !== null);
  if (typeof document !== 'undefined')
    document.documentElement.dataset.nav = rail ? 'rail' : mode === 'phone' ? 'tabs' : 'bar';
  return rail;
}

export function useRailNav(): boolean {
  useLayoutMode();
  return useSyncExternalStore(subscribeResize, railNavNow, () => false);
}

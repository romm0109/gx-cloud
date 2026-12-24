import { useSyncExternalStore } from 'react';

export type ControlsSide = 'right' | 'left';

const KEY = 'gx-controls-side';

function read(): ControlsSide {
  try {
    if (localStorage.getItem(KEY) === 'left') return 'left';
  } catch {
    /* storage unavailable */
  }
  return 'right';
}

let current: ControlsSide | null = null;
const listeners = new Set<() => void>();

function mirror(side: ControlsSide) {
  if (typeof document !== 'undefined')
    document.documentElement.dataset.controls = side;
}

function get(): ControlsSide {
  if (current === null) {
    current = read();
    mirror(current);
  }
  return current;
}

function set(side: ControlsSide) {
  current = side;
  try {
    localStorage.setItem(KEY, side);
  } catch {
    /* storage unavailable */
  }
  mirror(side);
  listeners.forEach((l) => l());
}

function subscribe(l: () => void) {
  listeners.add(l);
  return () => {
    listeners.delete(l);
  };
}

/** Test helper: forget the cached value so the next read hits storage. */
export function resetControlsSide() {
  current = null;
}

export function useControlsSide(): [ControlsSide, (s: ControlsSide) => void] {
  const side = useSyncExternalStore(subscribe, get, () => 'right' as const);
  return [side, set];
}

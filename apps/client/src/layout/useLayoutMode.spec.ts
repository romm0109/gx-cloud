import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { layoutModeNow, useLayoutMode, useTwoColumn } from './useLayoutMode';

type Listener = () => void;

/** Stubs matchMedia; `state.on` lists the queries that currently match. */
function stubMedia(on: string[]) {
  const state = { on, listeners: new Set<Listener>() };
  vi.stubGlobal('matchMedia', (q: string) => ({
    get matches() {
      return state.on.includes(q);
    },
    media: q,
    addEventListener: (_: string, l: Listener) => state.listeners.add(l),
    removeEventListener: (_: string, l: Listener) => state.listeners.delete(l),
  }));
  return state;
}

const PHONE = '(max-width: 599px)';
const RAIL = '(min-width: 600px) and (pointer: coarse)';
const TWO = '(min-width: 912px) and (pointer: coarse)';

afterEach(() => {
  delete document.documentElement.dataset.layout;
});

describe('useLayoutMode', () => {
  it('reports phone, rail and desktop', () => {
    stubMedia([PHONE]);
    expect(renderHook(() => useLayoutMode()).result.current).toBe('phone');
    stubMedia([RAIL]);
    expect(renderHook(() => useLayoutMode()).result.current).toBe('rail');
    stubMedia([]);
    expect(renderHook(() => useLayoutMode()).result.current).toBe('desktop');
  });

  it('is desktop without matchMedia', () => {
    vi.stubGlobal('matchMedia', undefined);
    expect(layoutModeNow()).toBe('desktop');
    expect(renderHook(() => useLayoutMode()).result.current).toBe('desktop');
  });

  it('switches mode and data-layout on a change event', () => {
    const state = stubMedia([PHONE]);
    const { result } = renderHook(() => useLayoutMode());
    expect(document.documentElement.dataset.layout).toBe('phone');
    act(() => {
      state.on = [RAIL];
      state.listeners.forEach((l) => l());
    });
    expect(result.current).toBe('rail');
    expect(document.documentElement.dataset.layout).toBe('rail');
  });
});

describe('useTwoColumn', () => {
  it('is true only in rail mode at the two-column width', () => {
    stubMedia([RAIL, TWO]);
    expect(renderHook(() => useTwoColumn()).result.current).toBe(true);
    stubMedia([RAIL]);
    expect(renderHook(() => useTwoColumn()).result.current).toBe(false);
    stubMedia([PHONE, TWO]);
    expect(renderHook(() => useTwoColumn()).result.current).toBe(false);
  });
});

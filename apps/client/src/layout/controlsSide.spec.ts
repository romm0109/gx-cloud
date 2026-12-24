import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetControlsSide, useControlsSide } from './controlsSide';

beforeEach(() => {
  localStorage.clear();
  resetControlsSide();
});
afterEach(() => {
  vi.restoreAllMocks();
  delete document.documentElement.dataset.controls;
});

describe('useControlsSide', () => {
  it('defaults to right', () => {
    const { result } = renderHook(() => useControlsSide());
    expect(result.current[0]).toBe('right');
    expect(document.documentElement.dataset.controls).toBe('right');
  });

  it('reads left from storage', () => {
    localStorage.setItem('gx-controls-side', 'left');
    const { result } = renderHook(() => useControlsSide());
    expect(result.current[0]).toBe('left');
    expect(document.documentElement.dataset.controls).toBe('left');
  });

  it('writes storage and dataset, updating every subscriber', () => {
    const a = renderHook(() => useControlsSide());
    const b = renderHook(() => useControlsSide());
    act(() => a.result.current[1]('left'));
    expect(localStorage.getItem('gx-controls-side')).toBe('left');
    expect(document.documentElement.dataset.controls).toBe('left');
    expect(a.result.current[0]).toBe('left');
    expect(b.result.current[0]).toBe('left');
  });

  it('survives storage that throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('denied');
    });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('denied');
    });
    const { result } = renderHook(() => useControlsSide());
    expect(result.current[0]).toBe('right');
    act(() => result.current[1]('left'));
    expect(result.current[0]).toBe('left');
  });
});

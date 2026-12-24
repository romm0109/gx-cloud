import { renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useScrollLock } from './scrollLock';

afterEach(() => vi.restoreAllMocks());

describe('useScrollLock', () => {
  it("keeps the scrollbar's space until the last lock goes", () => {
    vi.spyOn(document.documentElement, 'clientWidth', 'get').mockReturnValue(
      window.innerWidth - 15,
    );
    const a = renderHook(() => useScrollLock());
    const b = renderHook(() => useScrollLock());
    const { style } = document.body;
    expect([style.overflow, style.paddingRight]).toEqual(['hidden', '15px']);
    a.unmount();
    expect(style.overflow).toBe('hidden');
    b.unmount();
    expect([style.overflow, style.paddingRight]).toEqual(['', '']);
  });
});

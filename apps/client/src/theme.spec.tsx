import { render } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ThemeProvider, useForcedDark } from './theme';

function Forced() {
  useForcedDark();
  return null;
}

const root = document.documentElement;

function reset() {
  delete root.dataset.theme;
  localStorage.clear();
}

beforeEach(reset);
afterEach(() => {
  vi.restoreAllMocks();
  reset();
});

describe('useForcedDark', () => {
  it.each([undefined, 'light', 'dark'])(
    'forces dark while mounted and restores %s',
    (start) => {
      if (start !== undefined) root.dataset.theme = start;
      const { unmount } = render(<Forced />);
      expect(root.dataset.theme).toBe('dark');
      unmount();
      expect(root.dataset.theme).toBe(start);
      expect(root.hasAttribute('data-theme')).toBe(start !== undefined);
    },
  );

  it('never writes localStorage', () => {
    localStorage.setItem('gx-theme', 'light');
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const removeItem = vi.spyOn(Storage.prototype, 'removeItem');
    const { unmount } = render(<Forced />);
    unmount();
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
    expect(localStorage.getItem('gx-theme')).toBe('light');
  });

  it('keeps dark until the last user unmounts', () => {
    root.dataset.theme = 'light';
    const a = render(<Forced />);
    const b = render(<Forced />);
    expect(root.dataset.theme).toBe('dark');
    a.unmount();
    expect(root.dataset.theme).toBe('dark');
    b.unmount();
    expect(root.dataset.theme).toBe('light');
  });

  it('survives StrictMode double effects', () => {
    const { unmount } = render(
      <StrictMode>
        <Forced />
      </StrictMode>,
    );
    expect(root.dataset.theme).toBe('dark');
    unmount();
    expect(root.hasAttribute('data-theme')).toBe(false);
  });

  it('wins over a stored light pref inside ThemeProvider and restores it', () => {
    localStorage.setItem('gx-theme', 'light');
    const { rerender } = render(
      <ThemeProvider>
        <Forced />
      </ThemeProvider>,
    );
    expect(root.dataset.theme).toBe('dark');
    rerender(<ThemeProvider>{null}</ThemeProvider>);
    expect(root.dataset.theme).toBe('light');
    expect(localStorage.getItem('gx-theme')).toBe('light');
  });

  it('wins over the system pref inside ThemeProvider and clears it after', () => {
    const { rerender } = render(
      <ThemeProvider>
        <Forced />
      </ThemeProvider>,
    );
    expect(root.dataset.theme).toBe('dark');
    rerender(<ThemeProvider>{null}</ThemeProvider>);
    expect(root.hasAttribute('data-theme')).toBe(false);
    expect(localStorage.getItem('gx-theme')).toBeNull();
  });
});

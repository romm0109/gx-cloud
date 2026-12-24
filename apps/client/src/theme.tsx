import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  type ReactNode,
} from 'react';

export type ThemePref = 'system' | 'light' | 'dark';

const ThemeCtx = createContext<{
  pref: ThemePref;
  setPref: (p: ThemePref) => void;
}>({
  pref: 'system',
  setPref: () => {},
});

/**
 * Forced-dark bookkeeping shared by every `useForcedDark()` user: how many are
 * mounted, and the `data-theme` value to restore when the last one unmounts.
 */
const forced: { count: number; saved: string | undefined } = {
  count: 0,
  saved: undefined,
};

/**
 * Shows the page in the dark theme while the calling component is mounted,
 * without touching the stored preference. Restores the previous theme when the
 * last forced-dark component unmounts.
 */
export function useForcedDark() {
  useLayoutEffect(() => {
    const root = document.documentElement;
    if (forced.count === 0) forced.saved = root.dataset.theme;
    forced.count += 1;
    root.dataset.theme = 'dark';
    return () => {
      forced.count -= 1;
      if (forced.count > 0) return;
      forced.count = 0;
      if (forced.saved === undefined) delete root.dataset.theme;
      else root.dataset.theme = forced.saved;
      forced.saved = undefined;
    };
  }, []);
}

function readPref(): ThemePref {
  try {
    const v = localStorage.getItem('gx-theme');
    if (v === 'light' || v === 'dark') return v;
  } catch {
    /* storage unavailable */
  }
  return 'system';
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [pref, setPref] = useState<ThemePref>(readPref);
  useEffect(() => {
    const root = document.documentElement;
    const value = pref === 'system' ? undefined : pref;
    // While a page forces dark, only remember the pref for when it lets go.
    if (forced.count > 0) forced.saved = value;
    else if (value === undefined) delete root.dataset.theme;
    else root.dataset.theme = value;
    try {
      if (pref === 'system') localStorage.removeItem('gx-theme');
      else localStorage.setItem('gx-theme', pref);
    } catch {
      /* storage unavailable */
    }
  }, [pref]);
  return (
    <ThemeCtx.Provider value={{ pref, setPref }}>{children}</ThemeCtx.Provider>
  );
}

export const useTheme = () => useContext(ThemeCtx);

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { useQueryClient } from '@tanstack/react-query';
import { SETTINGS_KEY, updateSettings, useSettings } from '../api/settings';
import { useLogOut, useMe } from '../api/auth';
import { Icon, Logo } from './Icon';
import { useTheme, type ThemePref } from '../theme';
import { NotificationBell } from './NotificationBell';
import { MoreSheet } from './MoreSheet';
import {
  useLayoutMode,
  useRailNav,
  useTwoColumn,
} from '../layout/useLayoutMode';
import { useControlsSide } from '../layout/controlsSide';
import { useScrollContinuity } from '../layout/continuity';
import { PageActionsProvider, useHasPageActions } from '../layout/PageActions';
import { RailActions } from './RailActions';
import { ActionBar } from './ActionBar';
import { BetaBadge } from './BetaBadge';
import { VerifyEmailBanner } from './VerifyEmailBanner';
import './AppShell.css';

const NEXT: Record<ThemePref, ThemePref> = {
  system: 'light',
  light: 'dark',
  dark: 'system',
};
const THEME_ICON = { system: 'monitor', light: 'sun', dark: 'moon' } as const;

export function ThemeToggle() {
  const { pref, setPref } = useTheme();
  return (
    <button
      type="button"
      className="shell-icon-btn"
      onClick={() => setPref(NEXT[pref])}
      aria-label={`Theme: ${pref}. Switch to ${NEXT[pref]}`}
      title={`Theme: ${pref}`}
    >
      <Icon name={THEME_ICON[pref]} size={18} strokeWidth={1.8} />
    </button>
  );
}

/** The first two letters of the email's local part, uppercased. */
export function initialsOf(email: string): string {
  return (email.split('@')[0] ?? '').slice(0, 2).toUpperCase();
}

/** The browser's IANA timezone, or null if the browser doesn't say. */
function browserTimezone(): string | null {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  } catch {
    return null;
  }
}

/** Saves the browser's timezone for emails ("resets at 02:00"), at most once per page load. */
function useSaveBrowserTimezone(loggedIn: boolean) {
  const settings = useSettings({ enabled: loggedIn }).data;
  const qc = useQueryClient();
  const sent = useRef(false);
  useEffect(() => {
    if (!settings || sent.current) return;
    const timezone = browserTimezone();
    if (!timezone || timezone === settings.timezone) return;
    sent.current = true;
    updateSettings({ timezone }).then(
      (data) => qc.setQueryData(SETTINGS_KEY, data),
      () => {
        // Not worth bothering the user: emails fall back to UTC.
      },
    );
  }, [settings, qc]);
}

const SHORT_NAMES: Record<string, string> = {
  '/runs': 'Runs',
  '/notifications': 'Needs you',
  '/usage': 'Usage',
  '/settings': 'Settings',
};

/** `document.title` without the app suffix, kept current as pages change it. */
function useDocumentTitle(): string {
  const [title, setTitle] = useState(document.title);
  useEffect(() => {
    const read = () => setTitle(document.title);
    read();
    const obs = new MutationObserver(read);
    obs.observe(document.head, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    return () => obs.disconnect();
  }, []);
  return title.replace(/\s*·\s*gx Cloud$/, '');
}

function useRouteTitle(): string {
  const { pathname } = useLocation();
  const docTitle = useDocumentTitle();
  if (/^\/runs\/[^/]+\/?$/.test(pathname))
    return docTitle === 'gx Cloud' ? '' : docTitle;
  return SHORT_NAMES[pathname.replace(/(.)\/$/, '$1')] ?? '';
}

/** Hides the tab bar while a text field has focus (the on-screen keyboard is up). */
function useKeyboardUp(): boolean {
  const [up, setUp] = useState(false);
  useEffect(() => {
    const editable = (t: EventTarget | null) =>
      t instanceof Element &&
      t.matches(
        'input, textarea, select, [contenteditable]:not([contenteditable="false"])',
      );
    const onIn = (e: FocusEvent) => editable(e.target) && setUp(true);
    const onOut = () => setUp(false);
    document.addEventListener('focusin', onIn);
    document.addEventListener('focusout', onOut);
    return () => {
      document.removeEventListener('focusin', onIn);
      document.removeEventListener('focusout', onOut);
    };
  }, []);
  return up;
}

// Notifications aren't a destination: the bell opens the notification center
// over the page, so they stay out of the tab bar and the rail's nav items.
const NAV = [
  { to: '/runs', label: 'Runs', icon: 'list' },
  { to: '/usage', label: 'Usage', icon: 'chart' },
  { to: '/settings', label: 'Settings', icon: 'settings' },
] as const;

/** A main tab. Pressing the one you are on goes back to the top instead of opening it again. */
function TabLink({
  to,
  className,
  children,
}: {
  to: string;
  className?: string;
  children: ReactNode;
}) {
  const here = useLocation();
  const open = here.pathname === to;
  return (
    <NavLink
      to={to}
      className={className}
      viewTransition={!open}
      onClick={(e) => {
        if (!open || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
        // With a filter or a section in the address, still go: it clears them.
        if (!here.search && !here.hash) e.preventDefault();
        const reduce = window.matchMedia?.(
          '(prefers-reduced-motion: reduce)',
        ).matches;
        document.documentElement.scrollTo?.({
          top: 0,
          behavior: reduce ? 'auto' : 'smooth',
        });
      }}
    >
      {children}
    </NavLink>
  );
}

function MainNavItems({ kind }: { kind: 'tab' | 'rail' }) {
  return NAV.map((n) => (
    <TabLink key={n.to} to={n.to} className={`${kind}-item`}>
      <span className="nav-icon">
        <Icon name={n.icon} size={22} strokeWidth={1.8} />
      </span>
      <span className="nav-label">{n.label}</span>
    </TabLink>
  ));
}

export function AppShell() {
  return (
    <PageActionsProvider>
      <div className="shell-light" aria-hidden="true" />
      <AppShellInner />
    </PageActionsProvider>
  );
}

function AppShellInner() {
  const me = useMe().data;
  useSaveBrowserTimezone(Boolean(me));
  const email = me?.email ?? '';
  const logOut = useLogOut();
  const navigate = useNavigate();
  const mode = useLayoutMode();
  const railNav = useRailNav();
  const tabsNav = mode === 'phone' && !railNav;
  useTwoColumn();
  const [side] = useControlsSide();
  const title = useRouteTitle();
  const keyboardUp = useKeyboardUp();
  const hasActions = useHasPageActions();
  const [moreOpen, setMoreOpen] = useState(false);
  useScrollContinuity(mode);
  useEffect(() => setMoreOpen(false), [mode]);
  const onLogOut = () =>
    logOut.mutate(undefined, { onSettled: () => navigate('/login') });

  const moreButton = (cls: string) => (
    <button
      type="button"
      className={cls}
      aria-label="More"
      aria-haspopup="dialog"
      aria-expanded={moreOpen}
      onClick={() => setMoreOpen(true)}
    >
      <Icon name="more" size={22} strokeWidth={1.8} />
    </button>
  );

  const top =
    mode === 'desktop' ? (
      <header className="shell-bar">
        <Link to="/runs" className="shell-brand" aria-label="gx Cloud (beta)">
          <Logo />
          <span>gx Cloud</span>
          <BetaBadge />
        </Link>
        <nav aria-label="Main" className="shell-nav">
          <TabLink to="/runs">
            Runs
          </TabLink>
          <TabLink to="/usage">
            Usage
          </TabLink>
          <TabLink to="/settings">
            Settings
          </TabLink>
        </nav>
        <div className="shell-tools">
          <ThemeToggle />
          <NotificationBell />
          <Link
            to="/settings#account"
            className="shell-avatar"
            aria-label={`Account: ${email}`}
          >
            {initialsOf(email)}
          </Link>
          <button
            type="button"
            className="shell-icon-btn shell-text-btn"
            aria-label="Log out"
            onClick={onLogOut}
            disabled={logOut.isPending}
          >
            <Icon
              name="exit"
              size={18}
              strokeWidth={1.8}
              className="shell-logout-icon"
            />
            <span className="shell-logout-label">Log out</span>
          </button>
        </div>
      </header>
    ) : tabsNav ? (
      <header className="shell-top">
        <Link to="/runs" className="shell-brand" aria-label="gx Cloud (beta)">
          <Logo />
          <BetaBadge />
        </Link>
        <p className="shell-top-title" aria-hidden="true">
          {title}
        </p>
        <NotificationBell />
        {moreButton('shell-icon-btn')}
      </header>
    ) : null;

  const rail = railNav ? (
    <nav aria-label="Main" className="shell-rail">
      <Link to="/runs" className="rail-logo" aria-label="gx Cloud">
        <Logo />
      </Link>
      <div className="rail-bell">
        <NotificationBell variant="rail" />
      </div>
      <MainNavItems kind="rail" />
      <div className="rail-spacer" />
      <div className="rail-actions">
        <RailActions />
      </div>
      {moreButton('rail-item rail-more')}
    </nav>
  ) : null;

  const tabs = tabsNav ? (
    <nav aria-label="Main" className="shell-tabs">
      <MainNavItems kind="tab" />
    </nav>
  ) : null;

  return (
    <div
      className="shell"
      data-mode={mode}
      data-nav={railNav ? 'rail' : tabsNav ? 'tabs' : 'bar'}
      data-controls={side}
      data-keyboard={keyboardUp ? 'up' : undefined}
      data-action-bar={tabsNav && hasActions ? 'on' : undefined}
    >
      <a href="#main" className="skip-link">
        Skip to content
      </a>
      {top}
      {rail}
      <main id="main">
        <VerifyEmailBanner className="shell-banner" />
        <Outlet />
      </main>
      {tabsNav && <ActionBar side={side} keyboardUp={keyboardUp} />}
      {tabs}
      <MoreSheet
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        email={email}
        onLogOut={onLogOut}
        loggingOut={logOut.isPending}
      />
    </div>
  );
}

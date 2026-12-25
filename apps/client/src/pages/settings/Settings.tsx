import { gitHostText } from '@graph-execution-cloud/contracts';
import { useTwoColumn } from '../../layout/useLayoutMode';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router';
import {
  AccountSection,
  AppearanceSection,
  AgentSection,
  AiAccessSection,
  ApiKeysSection,
  ConnectedAppsSection,
  GitHubSection,
  IntegrationsSection,
  ModelsSection,
  NotificationsSection,
  SignInMethodsSection,
} from './Sections';
import { RunDefaultsSection } from './RunDefaultsSection';
import { PrsSection } from './PrsSection';
import { useApiKeysQuery } from '../../api/api-keys';
import { sectionInView } from './sectionInView';
import './Settings.css';

export const SETTINGS_SECTIONS = [
  { id: 'api-keys', label: 'API keys' },
  { id: 'agent', label: 'Connect your agent' },
  { id: 'connected-apps', label: 'Connected apps' },
  { id: 'sign-in-methods', label: 'Sign-in methods' },
  { id: 'github', label: gitHostText('GitHub') },
  { id: 'ai-access', label: 'AI access' },
  { id: 'models', label: 'Models' },
  { id: 'run-defaults', label: 'Run defaults' },
  { id: 'prs', label: 'PRs' },
  { id: 'notifications', label: 'Notifications' },
  { id: 'integrations', label: 'Integrations' },
  { id: 'appearance', label: 'Appearance' },
  { id: 'account', label: 'Account' },
] as const;

type SectionId = (typeof SETTINGS_SECTIONS)[number]['id'];

export function SettingsPage() {
  const { hash } = useLocation();
  const keyCount = useApiKeysQuery().data?.items.length ?? 0;
  const [active, setActive] = useState<SectionId>('api-keys');
  const picked = useRef(false);

  // Scroll to #section on load and whenever the hash changes.
  useEffect(() => {
    const id = hash.replace(/^#/, '');
    if (!id) return;
    const el = document.getElementById(id);
    if (!el) return;
    const reduce = window.matchMedia?.(
      '(prefers-reduced-motion: reduce)',
    ).matches;
    // Wait a frame so layout is settled on first render.
    const raf = requestAnimationFrame(() =>
      el.scrollIntoView({
        behavior: reduce ? 'auto' : 'smooth',
        block: 'start',
      }),
    );
    if (SETTINGS_SECTIONS.some((s) => s.id === id)) {
      picked.current = true;
      setActive(id as SectionId);
    }
    return () => cancelAnimationFrame(raf);
  }, [hash]);

  // Highlight the section being read. A section picked by hand stays lit until the reader scrolls.
  useEffect(() => {
    const read = () => {
      if (picked.current) return;
      const tops = SETTINGS_SECTIONS.map(
        (s) => document.getElementById(s.id)?.getBoundingClientRect().top ?? 0,
      );
      const { scrollHeight, clientHeight, scrollTop } =
        document.documentElement;
      const left = scrollHeight - clientHeight - scrollTop;
      const i = sectionInView(tops, { viewport: clientHeight, left });
      setActive(SETTINGS_SECTIONS[i]!.id);
    };
    const free = () => {
      picked.current = false;
    };
    const byHand = ['wheel', 'touchmove', 'pointerdown', 'keydown'];
    byHand.forEach((e) => window.addEventListener(e, free, { passive: true }));
    window.addEventListener('scroll', read, { passive: true });
    return () => {
      byHand.forEach((e) => window.removeEventListener(e, free));
      window.removeEventListener('scroll', read);
    };
  }, []);

  // Keep the active item visible in the horizontal scroller on phones.
  useEffect(() => {
    // Adjust only the list's horizontal scroll so a page scroll in progress isn't interrupted.
    const a = document.getElementById(`snav-${active}`);
    const ul = a?.closest('ul');
    if (!a || !ul || ul.scrollWidth <= ul.clientWidth) return;
    const left = a.offsetLeft - ul.offsetLeft;
    if (
      left < ul.scrollLeft ||
      left + a.offsetWidth > ul.scrollLeft + ul.clientWidth
    ) {
      ul.scrollLeft = left - 16;
    }
  }, [active]);

  const two = useTwoColumn();
  return (
    <div className={`settings-layout${two ? ' split-fold' : ''}`}>
      <nav
        aria-label="Settings"
        data-orientation={two ? 'vertical' : 'horizontal'}
        className={`settings-nav${two ? ' fold-content' : ''}`}
      >
        <h1 className="page-title" style={{ margin: '0 0 20px' }}>
          Settings
        </h1>
        <ul>
          {SETTINGS_SECTIONS.map((s) => (
            <li key={s.id}>
              <Link
                id={`snav-${s.id}`}
                to={{ hash: `#${s.id}` }}
                aria-current={active === s.id ? 'true' : undefined}
                onClick={() => {
                  picked.current = true;
                  setActive(s.id);
                  // Same hash again: the router won't change, so scroll here.
                  if (hash === `#${s.id}`)
                    document
                      .getElementById(s.id)
                      ?.scrollIntoView({ block: 'start' });
                }}
              >
                {s.label}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
      <div className={`settings-main${two ? ' fold-controls' : ''}`}>
        <ApiKeysSection />
        <AgentSection />
        <ConnectedAppsSection />
        <SignInMethodsSection />
        <GitHubSection />
        <AiAccessSection />
        <ModelsSection />
        <RunDefaultsSection />
        <PrsSection />
        <NotificationsSection />
        <IntegrationsSection />
        <AppearanceSection />
        <AccountSection keyCount={keyCount} />
      </div>
    </div>
  );
}

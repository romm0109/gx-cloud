import {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type MouseEvent,
} from 'react';
import type { Me } from '@graph-execution-cloud/contracts';
import { Link } from 'react-router';
import { BrandLink } from '../../components/BrandLink';
import { Logo } from '../../components/Icon';
import { PHONE_QUERY } from '../../layout/breakpoints';
import { useForcedDark } from '../../theme';
import { useLaunch } from './launch/useLaunch';
import { prefersReducedMotion } from './motion';
import { Room } from './room/Room';
import { Opener } from './scenes/Opener';
import { CtaScene, OssScene, ProblemScene } from './scenes/Scenes';
import { Walkthrough } from './walkthrough/Walkthrough';
import './scenes/Scenes.css';
import '../../styles/showcase.css';
import './LandingPage.css';

const TITLE = 'gx Cloud: from PRD to pull requests';
const GITHUB_URL = 'https://github.com/romm0109/graph-execution';
const EXTERNAL = { target: '_blank', rel: 'noopener noreferrer' } as const;

function subscribePhone(onChange: () => void) {
  if (typeof window.matchMedia !== 'function') return () => undefined;
  const list = window.matchMedia(PHONE_QUERY);
  list.addEventListener?.('change', onChange);
  return () => list.removeEventListener?.('change', onChange);
}
const isPhone = () =>
  typeof window.matchMedia === 'function' &&
  window.matchMedia(PHONE_QUERY).matches;

/** True under 600px; false where `matchMedia` is missing (jsdom). */
function usePhone(): boolean {
  return useSyncExternalStore(subscribePhone, isPhone, () => false);
}

function useScrolled(): boolean {
  const [scrolled, setScrolled] = useState(() => window.scrollY > 0);
  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 0);
    onScroll();
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  return scrolled;
}

/** Where a logged-in visitor's calls to action go: onboarding until it is done, then the runs. */
const APP_HOME = '/home';

/**
 * The public, always-dark landing page shown at `/` to everyone. With `me` (a logged-in
 * visitor) the top bar shows their account and every call to action leads into the app.
 */
export function LandingPage({ me }: { me?: Me } = {}) {
  useForcedDark();
  const rootRef = useRef<HTMLDivElement>(null);
  const phone = usePhone();
  const scrolled = useScrolled();
  const [reduced] = useState(prefersReducedMotion);
  const [live, setLive] = useState(false);
  const onLaunch = useLaunch();

  useEffect(() => {
    const previous = document.title;
    document.title = TITLE;
    return () => {
      document.title = previous;
    };
  }, []);

  const toHow = (e: MouseEvent<HTMLAnchorElement>) => {
    const how = document.getElementById('how');
    if (!how) return;
    e.preventDefault();
    how.scrollIntoView?.({
      behavior: prefersReducedMotion() ? 'auto' : 'smooth',
    });
  };

  return (
    <>
      {!reduced && <Room live={live} />}
      <div className="landing" ref={rootRef} onClickCapture={onLaunch}>
        <header
          className={`sc-topbar sc-topbar-sticky${scrolled ? ' is-scrolled' : ''}`}
        >
          <BrandLink />
          <div className="landing-topbar-actions">
            {me ? (
              <>
                {!phone && (
                  <span className="landing-signed-in">
                    Signed in as <strong>{me.email}</strong>
                  </span>
                )}
                <Link
                  to={APP_HOME}
                  className="sc-btn sc-btn-primary landing-topbar-btn"
                >
                  {phone ? 'Runs' : 'Go to runs'}
                </Link>
              </>
            ) : (
              <>
                <Link to="/login" className="landing-link">
                  Log in
                </Link>
                <Link
                  to="/signup"
                  className="sc-btn sc-btn-primary landing-topbar-btn"
                >
                  {phone ? 'Sign up' : 'Get started'}
                </Link>
              </>
            )}
          </div>
        </header>

        <main>
          <Opener
            ctaTo={me ? APP_HOME : '/signup'}
            ctaLabel={me ? 'Go to runs' : 'Get started'}
            onHow={toHow}
            onRoom={() => setLive(true)}
          />
          <ProblemScene />
          <Walkthrough phone={phone} />
          <OssScene />
          <CtaScene
            ctaTo={me ? APP_HOME : '/signup'}
            ctaLabel={me ? 'Go to runs' : 'Get started'}
          />
        </main>

        <footer className="landing-footer">
          <span className="landing-footer-brand">
            <Logo />
            <span>gx Cloud</span>
          </span>
          <span className="landing-footer-links">
            {me ? (
              <Link to={APP_HOME} className="landing-link">
                Your runs
              </Link>
            ) : (
              <>
                <Link to="/login" className="landing-link">
                  Log in
                </Link>
                <Link to="/signup" className="landing-link">
                  Sign up
                </Link>
              </>
            )}
            <a href={GITHUB_URL} {...EXTERNAL} className="landing-link">
              GitHub
            </a>
            <Link to="/terms" className="landing-link">
              Terms
            </Link>
            <Link to="/privacy" className="landing-link">
              Privacy
            </Link>
          </span>
          <span>© 2026 gx Cloud</span>
        </footer>
      </div>
    </>
  );
}

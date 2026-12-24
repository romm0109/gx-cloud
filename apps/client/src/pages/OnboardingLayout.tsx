import type { ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { useLogOut } from '../api/auth';
import { BrandLink } from '../components/BrandLink';
import { VerifyEmailBanner } from '../components/VerifyEmailBanner';
import { useForcedDark } from '../theme';
import '../styles/showcase.css';
import './OnboardingLayout.css';

/** Full-screen, always-dark frame for /onboarding: brand + `Log out`, no app shell. */
export function OnboardingLayout({ children }: { children: ReactNode }) {
  useForcedDark();
  const navigate = useNavigate();
  const logOut = useLogOut();
  const onLogOut = () =>
    logOut.mutate(undefined, { onSettled: () => void navigate('/login') });

  return (
    <div className="ob-layout sc-space">
      <header className="sc-topbar">
        <BrandLink />
        <button
          type="button"
          className="sc-btn sc-btn-ghost ob-logout"
          onClick={onLogOut}
          disabled={logOut.isPending}
        >
          Log out
        </button>
      </header>
      <main className="ob-layout-main">
        <VerifyEmailBanner />
        {children}
      </main>
    </div>
  );
}

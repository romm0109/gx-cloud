import { useMe } from '../../api/auth';
import { useForcedDark } from '../../theme';
import { LandingPage } from './LandingPage';

/**
 * `/`: the landing page for everyone. A logged-in visitor sees it too, with their account in
 * the top bar and every call to action leading into the app (`/home`) instead of sign up.
 */
export function HomePage() {
  useForcedDark();
  const me = useMe();
  if (me.isPending) return <div className="page-loading" aria-busy="true" />;
  return <LandingPage me={me.isError ? undefined : me.data} />;
}

import { Navigate } from 'react-router';
import { useOnboarding } from '../api/onboarding';

/** `/home`: unfinished users go to onboarding, everyone else to their runs. */
export function HomeRedirect() {
  const onboarding = useOnboarding();
  if (onboarding.isPending) return null;
  // If the check fails, the runs list is the safe default.
  return (
    <Navigate
      to={onboarding.data?.done === false ? '/onboarding' : '/runs'}
      replace
    />
  );
}

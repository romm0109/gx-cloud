import type { ReactNode } from 'react';
import { Navigate, useLocation } from 'react-router';
import { useMe } from '../api/auth';
import { ApiError } from '../api/client';
import { AwaitingApprovalPage } from '../pages/auth/Approval';

/**
 * Renders `children` for a logged-in user, sends everyone else to /login (and back afterwards).
 * A user whose account is waiting for approval, or was not approved, sees that instead.
 * With `allowSuspended`, a suspended user (`403 account_suspended`) also gets `children`, which
 * then show the suspended message themselves (the connect page does).
 */
export function RequireAuth({
  children,
  allowSuspended = false,
}: {
  children: ReactNode;
  allowSuspended?: boolean;
}) {
  const me = useMe();
  const location = useLocation();

  if (me.isPending) return <div className="page-loading" aria-busy="true" />;
  if (me.isError) {
    const err = me.error;
    if (
      allowSuspended &&
      err instanceof ApiError &&
      err.status === 403 &&
      err.code === 'account_suspended'
    )
      return <>{children}</>;
    if (err instanceof ApiError && (err.status === 401 || err.status === 403)) {
      return (
        <Navigate
          to="/login"
          replace
          state={{ from: location.pathname + location.search }}
        />
      );
    }
    return (
      <main className="page-loading" role="alert">
        <p>{err.message}</p>
        <button type="button" className="btn" onClick={() => void me.refetch()}>
          Try again
        </button>
      </main>
    );
  }
  if (me.data.approval !== 'approved')
    return (
      <AwaitingApprovalPage email={me.data.email} approval={me.data.approval} />
    );
  return <>{children}</>;
}

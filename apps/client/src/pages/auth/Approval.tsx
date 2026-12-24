// Invite-only sign-up: the screen a waiting (or rejected) user sees, and the owner's review page.
import type { Approval, SignupReviewResponse } from '@graph-execution-cloud/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router';
import { useLogOut, useSignupReview } from '../../api/auth';
import { Icon } from '../../components/Icon';
import { AuthLayout } from './AuthPages';

/** Shown in place of the app while the account is `pending` or `rejected`. */
export function AwaitingApprovalPage({
  email,
  approval,
}: {
  email: string;
  approval: Exclude<Approval, 'approved'>;
}) {
  const ids = useId();
  const navigate = useNavigate();
  const logOut = useLogOut();
  const onLogOut = () =>
    logOut.mutate(undefined, { onSettled: () => void navigate('/login') });

  return (
    <AuthLayout>
      <section className="auth-card" aria-labelledby={`${ids}-h`}>
        <span aria-hidden="true" className="auth-tile auth-tile-accent">
          <Icon name={approval === 'pending' ? 'mail' : 'alert'} size={24} />
        </span>
        {approval === 'pending' ? (
          <>
            <h1 id={`${ids}-h`}>Waiting for approval</h1>
            <p className="fg2">
              gx Cloud is invite-only for now. Your account,{' '}
              <strong style={{ color: 'var(--fg)' }}>{email}</strong>, is
              waiting for approval. We'll email you as soon as it's ready.
            </p>
          </>
        ) : (
          <>
            <h1 id={`${ids}-h`}>Account not approved</h1>
            <p className="fg2">
              gx Cloud is invite-only for now, and{' '}
              <strong style={{ color: 'var(--fg)' }}>{email}</strong> wasn't
              approved. Thanks for your interest.
            </p>
          </>
        )}
        <button
          type="button"
          className="btn auth-submit"
          onClick={onLogOut}
          disabled={logOut.isPending}
        >
          Log out
        </button>
      </section>
    </AuthLayout>
  );
}

/** `/signup-review?token=…`: the link in the owner's "new sign-up" email. */
export function SignupReviewPage() {
  const ids = useId();
  const [params] = useSearchParams();
  const token = (params.get('token') ?? '').trim();
  const { mutateAsync: review } = useSignupReview();
  const started = useRef(false);
  const [state, setState] = useState<
    | { kind: 'loading' }
    | { kind: 'ready'; request: SignupReviewResponse; busy: boolean }
    | { kind: 'error'; message: string }
  >({ kind: 'loading' });

  useEffect(() => {
    // StrictMode runs effects twice in dev: read the request once.
    if (started.current) return;
    started.current = true;
    if (!token) {
      setState({ kind: 'error', message: 'This review link is not valid.' });
      return;
    }
    review({ token }).then(
      (request) => setState({ kind: 'ready', request, busy: false }),
      (err: unknown) =>
        setState({
          kind: 'error',
          message: err instanceof Error ? err.message : String(err),
        }),
    );
  }, [token, review]);

  const decide = (decision: 'approve' | 'reject') => {
    if (state.kind !== 'ready') return;
    setState({ ...state, busy: true });
    review({ token, decision }).then(
      (request) => setState({ kind: 'ready', request, busy: false }),
      (err: unknown) =>
        setState({
          kind: 'error',
          message: err instanceof Error ? err.message : String(err),
        }),
    );
  };

  if (state.kind === 'loading')
    return (
      <AuthLayout>
        <section className="auth-card" aria-busy="true">
          <h1>Loading the request…</h1>
        </section>
      </AuthLayout>
    );

  if (state.kind === 'error')
    return (
      <AuthLayout>
        <section className="auth-card" aria-labelledby={`${ids}-h`}>
          <h1 id={`${ids}-h`}>This link doesn't work</h1>
          <p role="alert" className="auth-banner-err">
            {state.message}
          </p>
        </section>
      </AuthLayout>
    );

  const { request, busy } = state;
  const status = {
    pending: 'is waiting for your approval.',
    approved: "is approved. They got an email saying they're in.",
    rejected: "is rejected. They see a message saying they weren't approved.",
  }[request.approval];

  return (
    <AuthLayout>
      <section className="auth-card" aria-labelledby={`${ids}-h`}>
        <h1 id={`${ids}-h`}>Sign-up request</h1>
        <p className="fg2" role="status">
          <strong style={{ color: 'var(--fg)' }}>{request.email}</strong>{' '}
          {status}
        </p>
        {request.approval !== 'approved' && (
          <button
            type="button"
            className="btn btn-primary auth-submit"
            onClick={() => decide('approve')}
            disabled={busy}
          >
            Approve
          </button>
        )}
        {request.approval !== 'rejected' && (
          <button
            type="button"
            className="btn auth-submit"
            onClick={() => decide('reject')}
            disabled={busy}
          >
            Reject
          </button>
        )}
      </section>
    </AuthLayout>
  );
}

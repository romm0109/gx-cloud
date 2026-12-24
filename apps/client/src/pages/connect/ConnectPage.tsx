// PRD mcp-oauth › Dashboard: the page where a user allows an MCP app to connect to gx.
import { useId, type ReactNode } from 'react';
import { useParams } from 'react-router';
import type { ApiError } from '../../api/client';
import {
  useInteractionDecision,
  useInteractionDetails,
  type InteractionDecision,
} from '../../api/oauth';
import { InlineError, Skeleton } from '../../components/ui';
import { AuthLayout } from '../auth/AuthPages';

/**
 * A full navigation to `url` (the API's OAuth routes, on another host), not a router move.
 * An object so specs can replace `go`.
 */
export const connectNavigation = {
  go(url: string): void {
    window.location.assign(url);
  },
};

const EXPIRED_TEXT =
  'This connection request expired. Start again from your app.';

function ConnectCard({
  title,
  busy,
  children,
}: {
  title: string;
  busy?: boolean;
  children?: ReactNode;
}) {
  const id = useId();
  return (
    <AuthLayout>
      <section
        className="auth-card"
        aria-labelledby={`${id}-h`}
        aria-busy={busy || undefined}
      >
        <h1 id={`${id}-h`}>{title}</h1>
        {children}
      </section>
    </AuthLayout>
  );
}

function ExpiredCard() {
  return (
    <ConnectCard title="This link expired">
      <p className="fg2">{EXPIRED_TEXT}</p>
    </ConnectCard>
  );
}

/** `/connect/expired`: where the API sends a browser whose connection request is gone. */
export function ConnectExpiredPage() {
  return <ExpiredCard />;
}

/** `/connect/:uid`: "Connect {clientName} to gx?" with Allow and Cancel. */
export function ConnectPage() {
  const { uid = '' } = useParams();
  const details = useInteractionDetails(uid);
  const decision = useInteractionDecision(uid);

  if (details.isPending)
    return (
      <ConnectCard title="Connect an app to gx" busy>
        <Skeleton lines={3} label="Loading the connection request" />
      </ConnectCard>
    );

  if (details.isError) {
    const err: ApiError = details.error;
    if (err.code === 'interaction_expired') return <ExpiredCard />;
    if (err.code === 'account_suspended')
      return (
        <ConnectCard title="Can't connect this app">
          <p role="alert" className="fg2">
            {err.message}
          </p>
        </ConnectCard>
      );
    return (
      <ConnectCard title="Connect an app to gx">
        <InlineError
          action={
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void details.refetch()}
            >
              Try again
            </button>
          }
        >
          {err.message}
        </InlineError>
      </ConnectCard>
    );
  }

  const { clientName, email, redirectHost } = details.data;
  // Stay disabled after success too, while the browser leaves for `redirectTo`.
  const busy = decision.isPending || decision.isSuccess;
  const decide = (d: InteractionDecision) =>
    decision.mutate(d, {
      onSuccess: ({ redirectTo }) => connectNavigation.go(redirectTo),
    });
  const decisionError = decision.error;

  return (
    <ConnectCard title={`Connect ${clientName} to gx?`}>
      <p>
        {clientName} wants to use gx Cloud as {email}: start and continue runs,
        check their status and answer questions. It can do everything an API key
        can.
      </p>
      {decisionError &&
        (decisionError.code === 'interaction_expired' ? (
          <InlineError>{EXPIRED_TEXT}</InlineError>
        ) : (
          <InlineError>{decisionError.message}</InlineError>
        ))}
      <div style={{ display: 'flex', gap: 8 }}>
        <button
          type="button"
          className="btn btn-primary"
          disabled={busy}
          onClick={() => decide('confirm')}
        >
          Allow
        </button>
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() => decide('abort')}
        >
          Cancel
        </button>
      </div>
      <p className="auth-foot">You'll be sent back to {redirectHost}.</p>
    </ConnectCard>
  );
}

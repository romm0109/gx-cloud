import { gitHostName, gitHostText } from '@graph-execution-cloud/contracts';
// The GitHub banner (run-retry PRD §7.13): publishing waits because GitHub access was revoked,
// or because we lost access to one of the run's repos (R4.5).
import { Link } from 'react-router';
import { useRetryGitHub } from '../../api/runs';
import { Icon } from '../../components/Icon';
import type { Run } from '../../data/types';

/** A run that ended (the 7-day hold too): **Try again** still publishes, until the purge. */
const ENDED: readonly string[] = ['done', 'partial', 'cancelled', 'failed'];

export const GITHUB_RETRYING_TEXT = gitHostText(
  'GitHub is having trouble, retrying',
);

export const GITHUB_HOLD_TEXT = gitHostText(
  "GitHub access was revoked, so the pull requests can't be opened. Reconnect GitHub, and they'll open by themselves.",
);

/** `26 November 2026`, in the browser's time zone. */
function holdDate(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

/**
 * While the run opens its PRs and a publish is `retrying` (GitHub 5xx, 429 or network): "GitHub is
 * having trouble, retrying", nothing to do.
 * Shown while `run.publishing.blocked` (a live run whose slice couldn't publish, or a run in
 * `waiting_for_github`): **Reconnect GitHub**; the pull requests then open by themselves. When we
 * lost access to a repo (`publishing.reason === 'repo_access_lost'`): the repo and **Try again**.
 * Renders nothing otherwise.
 */
export function GitHubHoldBanner({
  run,
  className,
}: {
  run: Run;
  className?: string;
}) {
  if (!run.publishing?.blocked) {
    if (run.status === 'opening_prs' && run.publishing?.retrying)
      return (
        <section
          role="status"
          aria-label={gitHostText('GitHub status')}
          className={['banner-need', className].filter(Boolean).join(' ')}
          style={{ minWidth: 0 }}
        >
          <Icon
            name="alert"
            size={20}
            strokeWidth={2.2}
            style={{ color: 'var(--need)', flexShrink: 0 }}
          />
          <p style={{ flex: '1 1 240px', minWidth: 0, margin: 0 }}>
            <strong>{GITHUB_RETRYING_TEXT}</strong>
          </p>
        </section>
      );
    return null;
  }
  const holdUntil =
    run.status === 'waiting_for_github' ? run.publishing.holdUntil : null;
  if (run.publishing.reason === 'repo_access_lost')
    return (
      <RepoAccessLost
        runId={run.id}
        repo={run.publishing.repo ?? 'the repo'}
        holdUntil={holdUntil}
        ended={ENDED.includes(run.status)}
        className={className}
      />
    );

  return (
    <section
      aria-label={gitHostText('GitHub access')}
      aria-live="polite"
      className={['banner-need', className].filter(Boolean).join(' ')}
      style={{ minWidth: 0 }}
    >
      <Icon
        name="alert"
        size={20}
        strokeWidth={2.2}
        style={{ color: 'var(--need)', flexShrink: 0 }}
      />
      <p style={{ flex: '1 1 240px', minWidth: 0, margin: 0 }}>
        <strong>{GITHUB_HOLD_TEXT}</strong>
        {holdUntil && (
          <span className="fg2">
            {' '}
            The run waits until {holdDate(holdUntil)}.
          </span>
        )}
      </p>
      <div className="row wrap" style={{ gap: 8 }}>
        <Link to="/settings#github" className="btn btn-need">
          Reconnect {gitHostName()}
        </Link>
      </div>
    </section>
  );
}

/** We lost access to a repo (R4.5): the repo, and **Try again** (`POST …/retry-github`), its error inline. */
function RepoAccessLost({
  runId,
  repo,
  holdUntil,
  ended,
  className,
}: {
  runId: string;
  repo: string;
  holdUntil: string | null;
  /** The run ended: no 7-day promise any more. */
  ended: boolean;
  className?: string;
}) {
  const retry = useRetryGitHub(runId);
  return (
    <section
      aria-label={gitHostText('GitHub access')}
      aria-live="polite"
      className={['banner-need', className].filter(Boolean).join(' ')}
      style={{ minWidth: 0 }}
    >
      <Icon
        name="alert"
        size={20}
        strokeWidth={2.2}
        style={{ color: 'var(--need)', flexShrink: 0 }}
      />
      <p style={{ flex: '1 1 240px', minWidth: 0, margin: 0 }}>
        <strong>
          We lost access to <span className="mono">{repo}</span>.{' '}
          {ended
            ? 'Restore access to get your PRs.'
            : 'Restore access within 7 days to get your PRs.'}
        </strong>
        {holdUntil && (
          <span className="fg2">
            {' '}
            The run waits until {holdDate(holdUntil)}.
          </span>
        )}
        {retry.error && (
          <span
            role="alert"
            className="alert alert-err"
            style={{ display: 'block', marginTop: 8 }}
          >
            {retry.error.message}
          </span>
        )}
      </p>
      <div className="row wrap" style={{ gap: 8 }}>
        <button
          type="button"
          className="btn btn-need"
          disabled={retry.isPending}
          onClick={() => retry.mutate()}
        >
          Try again
        </button>
      </div>
    </section>
  );
}

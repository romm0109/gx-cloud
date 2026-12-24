import type {
  HourGrantView,
  UsageEntry,
  UsageView,
} from '@graph-execution-cloud/contracts';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useUsage, useUsageEntries } from '../api/usage';
import {
  NEEDS_INPUT,
  PAUSED,
  formatMinutes,
  runStatusLook,
} from '../data/status';
import { HoursBalanceMeter } from '../components/HoursBalanceMeter';
import { StatusPill } from '../components/ui';
import { moreHoursMailto } from '../lib/contact';
import './Usage.css';

/** Each refund reason in words (PRD 7.16). */
export const REFUND_REASON_TEXT: Record<string, string> = {
  ours: 'a problem on our side',
  internal_error: 'a problem on our side',
  sign_in_timeout: 'sign-in timed out',
  user_cancelled: 'cancelled before any task finished',
  setup_failed: 'your repo doesn’t install or build here',
  github_revoked: 'GitHub access wasn’t reconnected',
  approval_expired: 'the plan wasn’t approved in time',
  prd_incomplete: 'PRD incomplete',
  ai_unavailable: 'the AI provider couldn’t be reached',
  repo_access_lost: 'access to the repo was lost',
  out_of_hours: 'Out of working hours',
};

function limitRows(l: UsageView['limits']): [string, string][] {
  return [
    ['Runs at once', String(l.activeRuns)],
    ['Repos per run', String(l.reposPerRun)],
    ['Agents at once', String(l.agentsAtOnce)],
    ['Time to answer questions', formatMinutes(l.answerWindowMinutes)],
  ];
}

export const HOURS_RULES =
  "Hours count only while a run is building. Waiting for you, setup and opening PRs don't count. Runs that fail on our side are refunded. If your hours run out, the run saves its work and you can resume it within 30 days. Hours never expire.";

/** `+10 h`, `−5 h` (a real minus sign), `+1 h 30 min`. */
function signedHours(hours: number): string {
  const text = formatMinutes(Math.round(Math.abs(hours) * 60));
  return `${hours < 0 ? '−' : '+'}${text}`;
}

function grantLabel(g: HourGrantView): string {
  if (g.kind === 'trial') return 'Free trial';
  return g.hours < 0 ? 'Removed by gx' : 'Added by gx';
}

export function UsagePage() {
  const { data, isLoading, error } = useUsage();
  if (isLoading) {
    return (
      <div className="page rail-narrow" role="status">
        Loading usage…
      </div>
    );
  }
  if (error || !data) {
    return (
      <div className="page rail-narrow" role="alert">
        {error?.message ?? "Couldn't load your usage."}
      </div>
    );
  }
  const active = data.hours.activeRuns;
  return (
    <div className="page rail-narrow usage">
      <div className="row wrap" style={{ alignItems: 'baseline', gap: 12 }}>
        <h1 className="page-title grow">Usage</h1>
        <span className="fg2" style={{ fontSize: 13.5 }}>
          {data.hours.onTrial
            ? `Free trial · ${formatMinutes(Math.round(data.hours.grantedMs / 60_000))}`
            : 'Working hours'}
        </span>
      </div>

      <section aria-labelledby="u-balance" className="usage-balance">
        <h2 id="u-balance" className="sr-only">
          Balance
        </h2>
        <HoursBalanceMeter hours={data.hours} />
        <p className="fg2" style={{ margin: 0, fontSize: 13.5 }}>
          Need more hours? Email{' '}
          <a href={moreHoursMailto(data.contactEmail)}>{data.contactEmail}</a>
        </p>
        {active.length === 0 ? (
          <p className="fg2" style={{ margin: 0, fontSize: 15 }}>
            No active run
          </p>
        ) : (
          <ul
            aria-label="Active runs"
            style={{
              listStyle: 'none',
              margin: 0,
              padding: 0,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            {active.map((run) => (
              <li
                key={run.id}
                className="row wrap"
                style={{ gap: 8, alignItems: 'center' }}
              >
                <Link
                  to={`/runs/${run.id}`}
                  style={{
                    fontSize: 15,
                    fontWeight: 600,
                    color: 'var(--fg)',
                    textDecoration: 'none',
                  }}
                >
                  {run.title}
                </Link>
                <StatusPill
                  look={run.needsInput ? NEEDS_INPUT : runStatusLook(run.status)}
                  small
                />
                {run.paused && <StatusPill look={PAUSED} small />}
                <span className="mono fg2" style={{ fontSize: 12.5 }}>
                  {formatMinutes(Math.floor(run.usedMs / 60_000))} used
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="u-rules" className="usage-part">
        <h2 id="u-rules">
          How hours count
        </h2>
        <p className="usage-rules fg2">{HOURS_RULES}</p>
      </section>

      <section aria-labelledby="u-grants" className="usage-part">
        <h2 id="u-grants">
          Hours added
        </h2>
        {data.grants.length === 0 ? (
          <p className="fg2" style={{ margin: 0, fontSize: 14 }}>
            No hours added yet.
          </p>
        ) : (
          <ul
            aria-label="Hours added"
            style={{
              listStyle: 'none',
              margin: 0,
              padding: 0,
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
            }}
          >
            {data.grants.map((g) => (
              <li key={g.id} style={{ fontSize: 14 }}>
                <span>{`${grantLabel(g)} · ${signedHours(g.hours)}`}</span>
                {g.reason && <span className="fg2"> · {g.reason}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="u-limits" className="usage-part">
        <h2 id="u-limits">Plan limits</h2>
        <dl className="usage-limits">
          {limitRows(data.limits).map(([k, v]) => (
            <div key={k}>
              <dt className="fg3">{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </section>

      <Ledger latest={data.entries} hasMore={data.hasMoreEntries} />
    </div>
  );
}

/**
 * Working time by run and UTC day (`usage_days`): the latest 5, then "Show more" loads the
 * 30-day history 20 at a time as the end of the list scrolls into view.
 */
function Ledger({
  latest,
  hasMore,
}: {
  latest: UsageEntry[];
  hasMore: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const more = useUsageEntries({ enabled: expanded });
  const { hasNextPage, isFetchingNextPage, fetchNextPage } = more;
  const sentinel = useRef<HTMLDivElement>(null);
  const entries =
    expanded && more.data ? more.data.pages.flatMap((p) => p.entries) : latest;
  const canLoadMore =
    expanded && more.isSuccess && hasNextPage && !more.isFetchNextPageError;

  useEffect(() => {
    const el = sentinel.current;
    if (!canLoadMore || !el || typeof IntersectionObserver === 'undefined')
      return;
    const obs = new IntersectionObserver(
      (items) => {
        if (items.some((i) => i.isIntersecting) && !isFetchingNextPage)
          void fetchNextPage();
      },
      { rootMargin: '200px 0px' },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [canLoadMore, isFetchingNextPage, fetchNextPage]);

  const loading = expanded && (more.isLoading || isFetchingNextPage);
  return (
    <section aria-labelledby="u-ledger" className="usage-part">
      <h2 id="u-ledger">Working time by day</h2>
      {entries.length === 0 ? (
        <p className="fg2" style={{ margin: 0 }}>
          No working time in the last 30 days.
        </p>
      ) : (
        <ul
          aria-labelledby="u-ledger"
          style={{ listStyle: 'none', margin: 0, padding: 0, fontSize: 13.5 }}
        >
          {entries.map((e, i) => (
            <li
              key={`${e.runId ?? `deleted-${i}`}-${e.day}`}
              style={{
                padding: '12px 0',
                borderBottom: '1px solid var(--border)',
              }}
            >
              <EntryLine entry={e} />
            </li>
          ))}
        </ul>
      )}
      {!expanded && hasMore && (
        <div style={{ paddingTop: 12 }}>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setExpanded(true)}
          >
            Show more
          </button>
        </div>
      )}
      {loading && (
        <div
          role="status"
          className="fg2"
          style={{ paddingTop: 12, fontSize: 13 }}
        >
          Loading more…
        </div>
      )}
      {expanded && more.error && (
        <div
          role="alert"
          className="row"
          style={{ paddingTop: 12, gap: 12, fontSize: 13 }}
        >
          <span className="grow">
            {more.error.message || "Couldn't load more entries."}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() =>
              void (more.isFetchNextPageError
                ? fetchNextPage()
                : more.refetch())
            }
          >
            Try again
          </button>
        </div>
      )}
      {canLoadMore && (
        <div
          ref={sentinel}
          data-testid="usage-ledger-sentinel"
          aria-hidden
          style={{ height: 1 }}
        />
      )}
    </section>
  );
}

/**
 * `{run title} · {day} · {h min}`; a refunded row: `… · {reason ? `0 min · refunded: ${reason}` : '0 min · refunded'}`.
 * A deleted run's row reads `Deleted run`, with no link.
 */
function EntryLine({ entry }: { entry: UsageEntry }) {
  const reason =
    entry.reason && (REFUND_REASON_TEXT[entry.reason] ?? entry.reason);
  return (
    <>
      {entry.runId ? (
        <Link to={`/runs/${entry.runId}`}>{entry.runTitle ?? entry.runId}</Link>
      ) : (
        <span>Deleted run</span>
      )}
      <span className="fg2"> · {entry.day} · </span>
      {entry.refunded ? (
        <span className="mono" style={{ color: 'var(--ok)' }}>
          {reason ? `0 min · refunded: ${reason}` : '0 min · refunded'}
        </span>
      ) : (
        <span className="mono">
          {formatMinutes(Math.round(entry.ms / 60_000))}
        </span>
      )}
    </>
  );
}

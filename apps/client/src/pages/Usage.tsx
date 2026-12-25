import type { UsageEntry } from '@graph-execution-cloud/contracts';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { useUsage, useUsageEntries } from '../api/usage';
import {
  NEEDS_INPUT,
  PAUSED,
  formatMinutes,
  runStatusLook,
} from '../data/status';
import { StatusPill } from '../components/ui';
import './Usage.css';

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
  const active = data.activeRuns;
  return (
    <div className="page rail-narrow usage">
      <h1 className="page-title">Usage</h1>

      <section
        aria-labelledby="u-active"
        className="usage-part"
        style={{ marginTop: 32 }}
      >
        <h2 id="u-active">Active runs</h2>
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
                  look={
                    run.needsInput ? NEEDS_INPUT : runStatusLook(run.status)
                  }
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

/** `{run title} · {day} · {h min}`. A deleted run's row reads `Deleted run`, with no link. */
function EntryLine({ entry }: { entry: UsageEntry }) {
  return (
    <>
      {entry.runId ? (
        <Link to={`/runs/${entry.runId}`}>{entry.runTitle ?? entry.runId}</Link>
      ) : (
        <span>Deleted run</span>
      )}
      <span className="fg2"> · {entry.day} · </span>
      <span className="mono">
        {formatMinutes(Math.round(entry.ms / 60_000))}
      </span>
    </>
  );
}

// §6.3 Runs list. Design: docs/design/dashboard/screens/Runs.dc.html
import type { RunSummary } from '@graph-execution-cloud/contracts';
import { useMemo } from 'react';
import { Link, useSearchParams } from 'react-router';
import { usePageActions } from '../layout/PageActions';
import { toClientRun, usePrefetchRun, useRuns } from '../api/runs';
import { useHoursBalance } from '../api/usage';
import { HoursBalanceMeter } from '../components/HoursBalanceMeter';
import { Icon, Logo } from '../components/Icon';
import {
  ProviderChip,
  runTitleTransition,
  StatusPill,
  TaskTrack,
} from '../components/ui';
import { isActive, queueWaitText, runLook } from '../data/status';
import type { PullRequest, Run } from '../data/types';
import './RunsList.css';

type Filter = 'all' | 'active' | 'needs' | 'finished';

const FILTERS: { id: Filter; label: string; empty: string }[] = [
  { id: 'all', label: 'All', empty: 'No runs yet' },
  { id: 'active', label: 'Active', empty: 'No active runs' },
  { id: 'needs', label: 'Needs input', empty: 'Nothing needs your input' },
  { id: 'finished', label: 'Finished', empty: 'No finished runs' },
];

const FIRST_RUN =
  'Build docs/prd/export.md in acme/api and acme/web with gx Cloud.';

/** A run as the list shows it: the dashboard's `Run` plus the summary's derived fields. */
interface Row {
  run: Run;
  summary: RunSummary;
}

function matches(f: Filter, { run, summary }: Row) {
  if (f === 'active') return isActive(run.status);
  if (f === 'needs') return summary.needsInput;
  if (f === 'finished') return !isActive(run.status);
  return true;
}

/** Still going, or waiting for the user. */
const isNow = ({ run, summary }: Row) =>
  isActive(run.status) || summary.needsInput;

function prHref(pr: PullRequest) {
  return pr.url ?? `https://github.com/${pr.repo}/pull/${pr.number}`;
}

function RunRow({ run, summary }: Row) {
  const need = summary.needsInput;
  const look = runLook(run, need);
  const prefetchRun = usePrefetchRun();
  const prs = run.prs.filter((p) => p.number);
  return (
    <tr className={need ? 'runs-row is-need' : 'runs-row'}>
      <td className="runs-c-title" data-label="Run">
        <Link
          to={`/runs/${run.id}`}
          viewTransition
          style={runTitleTransition(run.id)}
          className="runs-title"
          onPointerEnter={() => prefetchRun(run.id)}
          onFocus={() => prefetchRun(run.id)}
        >
          {run.title}
        </Link>
        {need && (
          <Link
            to={
              summary.firstOpenQuestionId
                ? `/runs/${run.id}/questions/${summary.firstOpenQuestionId}`
                : `/runs/${run.id}`
            }
            className="runs-answer"
            aria-label={`Needs your input: answer the question for ${run.title}`}
          >
            Answer
            <Icon name="arrowRight" size={13} strokeWidth={2.2} />
          </Link>
        )}
      </td>
      <td data-label="Status" style={{ whiteSpace: 'nowrap' }}>
        <StatusPill look={look} small />
        {run.status === 'queued' && (
          <span
            className="fg3 runs-wait"
            style={{ marginLeft: 6, fontSize: 12 }}
          >
            {queueWaitText(run.queuePosition)}
          </span>
        )}
        {run.refunded && (
          <span className="fg3" style={{ marginLeft: 6, fontSize: 12 }}>
            Refunded
          </span>
        )}
      </td>
      <td data-label="Agent" style={{ whiteSpace: 'nowrap' }}>
        <ProviderChip provider={run.provider} />
      </td>
      <td data-label="Repos" className="fg2">
        <span className="runs-repos">
          {run.repos.map((r) => (
            <span key={r.name}>{r.name}</span>
          ))}
        </span>
      </td>
      <td data-label="Progress">
        <span className="runs-progress">
          <TaskTrack
            done={summary.tasksDone}
            total={summary.tasksTotal}
            state={need ? 'need' : isActive(run.status) ? 'active' : 'ended'}
          />
          <span className="fg2">
            {summary.tasksDone} / {summary.tasksTotal}
            <span className="sr-only"> tasks</span>
          </span>
        </span>
      </td>
      <td data-label="Started" className="fg2" style={{ whiteSpace: 'nowrap' }}>
        {run.startedAt}
      </td>
      <td data-label="Pull requests">
        {prs.length === 0 ? (
          <span className="fg3" aria-label="No pull requests">
            —
          </span>
        ) : (
          <span className="runs-prs">
            {prs.map((p) => (
              <span key={p.repo} className="runs-pr">
                <a
                  href={prHref(p)}
                  target="_blank"
                  rel="noreferrer"
                  className="runs-pr-link"
                >
                  {p.repo}#{p.number}
                </a>
                <span className="fg3">
                  {p.status === 'ready'
                    ? 'Ready'
                    : p.status === 'draft'
                      ? 'Draft'
                      : 'Pending'}
                </span>
              </span>
            ))}
          </span>
        )}
      </td>
    </tr>
  );
}

function RunsEmpty({ title }: { title: string }) {
  return (
    <section aria-labelledby="runs-empty-h" className="runs-empty">
      <span style={{ color: 'var(--fg3)' }}>
        <Logo size={40} />
      </span>
      <h2 id="runs-empty-h" style={{ fontSize: 16, fontWeight: 600 }}>
        {title}
      </h2>
      <p className="fg2" style={{ maxWidth: 460 }}>
        Runs start from your coding agent. Connect it once, then ask it to build
        a PRD with gx Cloud.
      </p>
      <code className="mono runs-empty-code">{FIRST_RUN}</code>
      <Link
        to="/settings#agent"
        className="btn btn-primary page-action-inline"
        style={{ height: 38, padding: '0 16px' }}
      >
        Connect your agent
      </Link>
    </section>
  );
}

export function RunsListPage() {
  const [params, setParams] = useSearchParams();
  const empty = params.get('empty') === '1';
  const raw = params.get('filter') as Filter | null;
  const filter: Filter = FILTERS.some((f) => f.id === raw)
    ? (raw as Filter)
    : 'all';
  const query = useRuns('all', { enabled: !empty });
  const hours = useHoursBalance({ enabled: !empty });
  const fetched = query.data?.runs;
  const source: Row[] = useMemo(
    () =>
      empty
        ? []
        : (fetched ?? []).map((summary) => ({
            run: toClientRun(summary),
            summary,
          })),
    [empty, fetched],
  );
  const rows = source.filter((r) => matches(filter, r));
  // What is going on comes first, larger; what is over follows, newest first in both.
  const now = rows.filter((r) => isNow(r));
  const earlier = rows.filter((r) => !isNow(r));
  const current = FILTERS.find((f) => f.id === filter)!;
  const showEmpty =
    !(!empty && (query.isPending || query.isError)) && rows.length === 0;
  usePageActions([
    ...(showEmpty
      ? [
          {
            id: 'runs-connect',
            label: 'Connect',
            longLabel: 'Connect your agent',
            icon: 'plug' as const,
            kind: 'primary' as const,
            to: '/settings#agent',
          },
        ]
      : []),
  ]);

  const pick = (f: Filter) => {
    const next = new URLSearchParams(params);
    if (f === 'all') next.delete('filter');
    else next.set('filter', f);
    setParams(next, { replace: true });
  };

  return (
    <div className="page runs-page">
      <div
        className="row wrap"
        style={{ alignItems: 'flex-end', gap: '12px 24px' }}
      >
        <div style={{ flex: '1 1 320px' }}>
          <h1 className="page-title">Runs</h1>
          <p className="fg2" style={{ marginTop: 6, fontSize: 15 }}>
            Start runs from your coding agent.
          </p>
          {hours.data && (
            <div style={{ marginTop: 8 }}>
              <HoursBalanceMeter hours={hours.data} compact />
            </div>
          )}
        </div>
        <div
          role="group"
          aria-label="Filter runs"
          className="segmented runs-filters"
        >
          {FILTERS.map((f) => {
            const count = source.filter((r) => matches(f.id, r)).length;
            return (
              <button
                key={f.id}
                type="button"
                aria-pressed={filter === f.id}
                onClick={() => pick(f.id)}
              >
                {f.label}
                <span className="fg3" style={{ fontSize: 12 }}>
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {!empty && query.isPending ? (
        <p className="fg2" role="status" style={{ padding: '24px 0' }}>
          Loading runs…
        </p>
      ) : !empty && query.isError ? (
        <p role="alert" className="fg2" style={{ padding: '24px 0' }}>
          {query.error.message}
        </p>
      ) : rows.length === 0 ? (
        <RunsEmpty
          title={source.length === 0 ? 'No runs yet' : current.empty}
        />
      ) : (
        <div className="card runs-card">
          <table className="runs-table">
            <caption className="sr-only">
              {current.label} runs, {rows.length} shown
            </caption>
            <thead>
              <tr>
                <th scope="col">Run</th>
                <th scope="col">Status</th>
                <th scope="col">Agent</th>
                <th scope="col">Repos</th>
                <th scope="col">Progress</th>
                <th scope="col">Started</th>
                <th scope="col">Pull requests</th>
              </tr>
            </thead>
            {[now, earlier].map(
              (group) =>
                group.length > 0 && (
                  <tbody
                    key={group === now ? 'now' : 'earlier'}
                    className={group === now ? 'is-now' : undefined}
                  >
                    {group.map((r) => (
                      <RunRow key={r.run.id} run={r.run} summary={r.summary} />
                    ))}
                  </tbody>
                ),
            )}
          </table>
        </div>
      )}
    </div>
  );
}

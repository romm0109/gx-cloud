// Task panel: title, state, dependencies, live activity, and Summary / Transcript / Diff stats tabs.
import { useState } from 'react';
import { Link } from 'react-router';
import { useTaskDetail } from '../../api/runs';
import { Pill } from '../../components/ui';
import { taskLook } from '../../data/status';
import type { Run, Task } from '../../data/types';
import { FailureCause } from './FailureCause';
import { Transcript } from './Transcript';

export type Tab = 'sum' | 'log' | 'diff';
const TABS: { key: Tab; label: string }[] = [
  { key: 'sum', label: 'Summary' },
  { key: 'log', label: 'Transcript' },
  { key: 'diff', label: 'Diff stats' },
];

const ids = (xs: number[]) =>
  xs.length ? xs.map((x) => `#${x}`).join(', ') : 'none';

export function TaskPanel({
  task: t,
  run,
  questionHref,
  tab: tabProp,
  onTab,
}: {
  task: Task;
  run: Run;
  questionHref?: string;
  /** Lifted tab state, so the tab survives a layout-mode change. */
  tab?: Tab;
  onTab?: (tab: Tab) => void;
}) {
  const [ownTab, setOwnTab] = useState<Tab>('sum');
  const tab = tabProp ?? ownTab;
  const setTab = onTab ?? setOwnTab;
  const look = taskLook(t);
  const unblocks = run.tasks
    .filter((x) => x.deps.includes(t.id))
    .map((x) => x.id);
  const live =
    t.state === 'running' || t.state === 'validating' || t.state === 'merging';

  // A real run's task (with an API id) loads its detail and transcript; preview tasks use the sample fields.
  const real = Boolean(t.apiId);
  const detailQuery = useTaskDetail(real ? run.id : undefined, t.apiId);
  const detail = detailQuery.data?.task;
  const diff = !real
    ? t.diff
    : detail
      ? detail.linesAdded || detail.linesDeleted || detail.diffFiles.length
        ? {
            added: detail.linesAdded,
            deleted: detail.linesDeleted,
            files: detail.diffFiles,
          }
        : undefined
      : t.diff;
  const summary = real ? (detail?.summary ?? t.summary) : t.summary;

  const onTabKey = (e: React.KeyboardEvent) => {
    const i = TABS.findIndex((x) => x.key === tab);
    let n = i;
    if (e.key === 'ArrowRight') n = (i + 1) % TABS.length;
    else if (e.key === 'ArrowLeft') n = (i + TABS.length - 1) % TABS.length;
    else return;
    e.preventDefault();
    setTab(TABS[n].key);
    document.getElementById(`tp-tab-${TABS[n].key}`)?.focus();
  };

  return (
    <div className="task-panel">
      <div
        className="stack"
        style={{ padding: '18px 20px 12px', gap: 14 }}
      >
        <div className="row">
          <span className="fg3" style={{ fontSize: 13 }}>
            Task #{t.id}
          </span>
          <Pill tone={look.tone} small>
            {look.label}
          </Pill>
        </div>
        <h2
          style={{
            fontSize: 19,
            fontWeight: 600,
            lineHeight: 1.3,
            letterSpacing: '-0.02em',
          }}
        >
          {t.title}
        </h2>
        <dl
          style={{
            margin: 0,
            display: 'grid',
            gridTemplateColumns: '96px 1fr',
            gap: '6px 12px',
            fontSize: 13,
          }}
        >
          <dt className="fg3">Depends on</dt>
          <dd className="mono" style={{ margin: 0, fontSize: 12.5 }}>
            {ids(t.deps)}
          </dd>
          <dt className="fg3">Unblocks</dt>
          <dd className="mono" style={{ margin: 0, fontSize: 12.5 }}>
            {ids(unblocks)}
          </dd>
          {real && detail && (detail.attempt > 1 || t.state === 'not_done') && (
            <>
              <dt className="fg3">Attempt</dt>
              <dd style={{ margin: 0, fontSize: 12.5 }}>
                Attempt {detail.attempt} of 3
              </dd>
            </>
          )}
          {diff && (
            <>
              <dt className="fg3">Diff</dt>
              <dd className="mono" style={{ margin: 0, fontSize: 12.5 }}>
                <span style={{ color: 'var(--ok)' }}>+{diff.added}</span>{' '}
                <span style={{ color: 'var(--err)' }}>−{diff.deleted}</span> in{' '}
                {diff.files.length} files
              </dd>
            </>
          )}
        </dl>
        <div
          aria-live="polite"
          className="row"
          style={{
            gap: 10,
            fontSize: 13.5,
          }}
        >
          {live && <span className="live-dot" aria-hidden="true" />}
          <span
            key={t.activity}
            className="fg2 fade-in"
            style={{
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
            }}
          >
            {t.activity}
          </span>
        </div>
      </div>
      <div
        role="tablist"
        aria-label="Task views"
        className="tabs"
        onKeyDown={onTabKey}
      >
        {TABS.map((x) => (
          <button
            key={x.key}
            id={`tp-tab-${x.key}`}
            type="button"
            role="tab"
            aria-selected={tab === x.key}
            aria-controls="tp-panel"
            tabIndex={tab === x.key ? 0 : -1}
            onClick={() => setTab(x.key)}
          >
            {x.label}
          </button>
        ))}
      </div>
      <div
        id="tp-panel"
        role="tabpanel"
        aria-labelledby={`tp-tab-${tab}`}
        className={`stack fg2${tab === 'log' ? ' tp-panel-log' : ''}`}
        style={{ padding: '16px 20px 20px', fontSize: 14, flex: 1 }}
      >
        {tab === 'sum' && (
          <>
            {t.state === 'not_done' && (
              <p className="task-failure">
                <FailureCause task={t} />
              </p>
            )}
            {t.state === 'not_started' && t.failureCause && run.waitingForAiSince && (
              <p className="task-failure">
                <FailureCause task={t} prefix="Waiting for the AI provider: " />
              </p>
            )}
            <p>{summary || 'No summary yet.'}</p>
            {detail?.spec && (
              <>
                <h3 className="fg3" style={{ fontSize: 12, fontWeight: 600 }}>
                  Spec
                </h3>
                <p style={{ whiteSpace: 'pre-wrap' }}>{detail.spec}</p>
              </>
            )}
            {t.state === 'escalated' && questionHref && (
              <Link
                to={questionHref}
                className="btn btn-need"
                style={{ alignSelf: 'flex-start' }}
              >
                Answer the question
              </Link>
            )}
          </>
        )}
        {tab === 'log' && (
          <Transcript
            runId={real ? run.id : undefined}
            apiTaskId={t.apiId}
            live={live}
            enabled={real && tab === 'log'}
            sampleSteps={real ? undefined : (t.transcript ?? [])}
            emptyText={real ? undefined : t.transcriptEmpty}
          />
        )}
        {tab === 'diff' &&
          (diff ? (
            <table
              style={{
                width: '100%',
                borderCollapse: 'collapse',
                fontSize: 12,
              }}
            >
              <caption
                style={{ textAlign: 'left', paddingBottom: 8, fontSize: 12.5 }}
                className="fg3"
              >
                <span className="mono">
                  <span style={{ color: 'var(--ok)' }}>+{diff.added}</span>{' '}
                  <span style={{ color: 'var(--err)' }}>−{diff.deleted}</span>
                </span>{' '}
                in {diff.files.length} files
              </caption>
              <thead className="sr-only">
                <tr>
                  <th>File</th>
                  <th>Added</th>
                  <th>Deleted</th>
                </tr>
              </thead>
              <tbody className="mono">
                {diff.files.map((f) => (
                  <tr
                    key={f.path}
                    style={{ borderTop: '1px solid var(--border)' }}
                  >
                    <td
                      style={{
                        padding: '6px 0',
                        color: 'var(--fg)',
                        wordBreak: 'break-all',
                      }}
                    >
                      {f.path}
                    </td>
                    <td
                      style={{
                        textAlign: 'right',
                        color: 'var(--ok)',
                        paddingLeft: 8,
                      }}
                    >
                      +{f.added}
                    </td>
                    <td
                      style={{
                        textAlign: 'right',
                        width: 36,
                        color: 'var(--err)',
                      }}
                    >
                      −{f.deleted}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <p className="fg3">No changes yet for this task.</p>
          ))}
      </div>
    </div>
  );
}

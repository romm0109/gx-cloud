// Run summary at phone width (screens/RunMobile.dc.html).
import { Link } from 'react-router';
import { Icon } from '../../components/Icon';
import {
  Pill,
  PrLink,
  prKey,
  SliceTag,
  PrStatus,
  ProviderChip,
  Rich,
  RunCompute,
  StatusPill,
} from '../../components/ui';
import { HoursBalanceMeter } from '../../components/HoursBalanceMeter';
import type { HoursBalanceView } from '@graph-execution-cloud/contracts';
import {
  joinIds,
  queueWaitText,
  runPhaseLabel,
  isWaiting,
  taskLook,
  type StatusLook,
} from '../../data/status';
import type { Question, Run, Task } from '../../data/types';
import { noPrReason } from './DeleteRun';
import { NO_CAUSE } from './FailureCause';
import { GitHubHoldBanner } from './GitHubHoldBanner';
import { ActivityFeed } from './ActivityFeed';
import { BaselineBadge } from './BaselineBadge';
import { DemoButton } from './DemoCard';
import { useLayoutMode } from '../../layout/useLayoutMode';

export function RunMobileSummary({
  run,
  look,
  questions,
  dailyHours,
}: {
  run: Run;
  look: StatusLook;
  questions: Question[];
  /** The account's hours left; omitted for an ended run. */
  dailyHours?: HoursBalanceView;
}) {
  const q = questions[0];
  const done = run.tasks.filter((t) => t.state === 'merged');
  const rest = run.tasks.filter((t) => t.state !== 'merged');
  const order: Record<string, number> = {
    escalated: 0,
    running: 1,
    validating: 1,
    merging: 1,
    not_started: 3,
  };
  const rank = (t: Task) => (isWaiting(t) ? 2 : (order[t.state] ?? 4));
  rest.sort((a, b) => rank(a) - rank(b) || a.id - b.id);
  const phase =
    run.status === 'queued'
      ? queueWaitText(run.queuePosition)
      : runPhaseLabel(run.status);
  const mobile = useLayoutMode() === 'phone';
  const failedSlices = (run.slices ?? []).filter((s) => s.state === 'failed');

  return (
    <div className="run-mobile">
      {q && (
        <Link
          to={`/runs/${run.id}/questions/${q.id}`}
          className="row page-action-inline"
          style={{
            gap: 12,
            padding: 14,
            borderRadius: 12,
            background: 'var(--need)',
            color: 'var(--need-on)',
            textDecoration: 'none',
            minHeight: 44,
          }}
        >
          <Icon name="alert" size={22} strokeWidth={2.2} />
          <span className="grow stack" style={{ gap: 0 }}>
            <strong style={{ fontWeight: 700 }}>
              {questions.length} question
              {questions.length > 1 ? 's need' : ' needs'} your answer
            </strong>
            <span style={{ fontSize: 13 }}>
              expires in <span className="mono">{q.expiresIn}</span>
            </span>
          </span>
          <span style={{ fontWeight: 700 }}>Answer</span>
        </Link>
      )}

      <GitHubHoldBanner run={run} />

      <section className="stack" style={{ gap: 10 }}>
        <Link
          to="/runs"
          className="fg3"
          style={{ fontSize: 13, color: 'var(--fg3)' }}
        >
          ← Runs
        </Link>
        <h1 style={{ fontSize: 21, fontWeight: 600, letterSpacing: '-0.01em' }}>
          {run.title}
        </h1>
        <div className="row wrap" style={{ gap: 6 }}>
          <StatusPill look={look} small />
          <ProviderChip provider={run.provider} />
          {run.repos.map((r) => (
            <span key={r.name} className="chip">
              {r.name}
            </span>
          ))}
          {mobile && <BaselineBadge run={run} />}
          {/* Phone only: the desktop header has its own (one `#demo` at a time). */}
          {mobile &&
            (run.status === 'done' || run.status === 'opening_prs') &&
            run.demo && <DemoButton runId={run.id} demo={run.demo} />}
        </div>
        <div className="card stack" style={{ gap: 6, padding: 12 }}>
          <div
            className="row"
            style={{ justifyContent: 'space-between', fontSize: 13 }}
          >
            <span className="fg3">
              {phase} · {done.length}/{run.tasks.length} tasks
            </span>
            <RunCompute
              usedMin={run.compute.usedMin}
              counting={run.compute.counting}
            />
          </div>
        </div>
        {dailyHours && (
          <div className="run-daily-hours">
            <HoursBalanceMeter hours={dailyHours} compact />
          </div>
        )}
      </section>

      {failedSlices.length > 0 && (
        <section aria-labelledby="mFailed" className="stack" style={{ gap: 8 }}>
          <h2 id="mFailed" className="m-h">
            Failed slices
          </h2>
          <ul className="m-tasks">
            {failedSlices.map((s) => (
              <li key={s.seq} className="m-failed" data-slice={s.seq}>
                <div className="grow stack" style={{ gap: 4, minWidth: 0 }}>
                  <div style={{ fontWeight: 600 }} className="m-wrap">
                    {s.seq}. {s.title}
                  </div>
                  {(s.failureReason ?? s.reason) && (
                    <div className="fg2 m-wrap">
                      {s.failureReason ?? s.reason}
                    </div>
                  )}
                  {run.tasks
                    .filter(
                      (t) => s.tasks.includes(t.id) && t.state === 'not_done',
                    )
                    .map((t) => (
                      <div
                        key={t.id}
                        className="fg2 m-wrap"
                        style={{ fontSize: 12.5 }}
                      >
                        <span className="mono fg3">T{t.id}: </span>
                        {t.failureCause ?? NO_CAUSE}
                      </div>
                    ))}
                </div>
              </li>
            ))}
          </ul>
        </section>
      )}

      {run.tasks.length > 0 && (
        <section aria-labelledby="mTasks" className="stack" style={{ gap: 8 }}>
          <h2 id="mTasks" className="m-h">
            Tasks
          </h2>
          <ul className="m-tasks">
            {rest.map((t) => (
              <MobileTask key={t.id} t={t} run={run} />
            ))}
            {done.length > 0 && (
              <li>
                <Icon
                  name="check"
                  size={14}
                  strokeWidth={2.6}
                  style={{ color: 'var(--ok)', marginTop: 3 }}
                />
                <div className="grow">
                  <div style={{ fontSize: 12 }}>
                    <span style={{ color: 'var(--ok)', fontWeight: 600 }}>
                      Done
                    </span>{' '}
                    <span className="fg3">· {done.length} tasks</span>
                  </div>
                  <div className="fg2" style={{ marginTop: 2 }}>
                    {done.map((t, i) => (
                      <span key={t.id}>
                        {i > 0 && ' · '}
                        <Link
                          to={`/runs/${run.id}/tasks/${t.id}`}
                          className="m-task-link"
                          style={{ display: 'inline' }}
                          aria-label={t.title}
                        >
                          #{t.id} {t.title}
                        </Link>
                      </span>
                    ))}
                  </div>
                </div>
              </li>
            )}
          </ul>
        </section>
      )}

      {/* The one Activity feed on a phone; RunPage renders the desktop one. */}
      {mobile && <ActivityFeed run={run} />}

      {run.decisions.some((d) => d.by !== 'open') && (
        <section aria-labelledby="mDec" className="stack" style={{ gap: 8 }}>
          <h2 id="mDec" className="m-h">
            Decisions
          </h2>
          {run.decisions
            .filter((d) => d.by !== 'open')
            .map((d) => (
              <div
                key={d.taskId}
                className="card stack"
                style={{ padding: '12px 14px', gap: 6, borderRadius: 12 }}
              >
                <div className="row" style={{ fontSize: 12 }}>
                  <span className="mono fg3">#{d.taskId}</span>
                  <Pill tone={d.by === 'You' ? 'accent' : 'neu'} small>
                    {d.by}
                  </Pill>
                </div>
                <div style={{ fontSize: 13.5 }}>
                  <Rich text={d.outcome} />
                </div>
              </div>
            ))}
        </section>
      )}

      <section aria-labelledby="mPr" className="stack" style={{ gap: 8 }}>
        <h2 id="mPr" className="m-h">
          Pull requests
        </h2>
        {run.prs.some((p) => p.number) ? (
          <ul className="m-tasks">
            {run.prs.map((pr) => (
              <li key={prKey(pr)} style={{ alignItems: 'center' }}>
                <span className="mono grow" style={{ fontSize: 13 }}>
                  <SliceTag pr={pr} prs={run.prs} />
                  {pr.repo} <PrLink pr={pr} />
                  {pr.slice !== undefined && (
                    <span className="fg3"> · slice {pr.slice}</span>
                  )}
                </span>
                <PrStatus status={pr.status} noPr={noPrReason(run)} />
              </li>
            ))}
          </ul>
        ) : (
          <p
            className="card fg2"
            style={{ padding: '12px 14px', borderRadius: 12, fontSize: 13.5 }}
          >
            One per repo, opened when tasks finish.
          </p>
        )}
      </section>

      <p className="fg3" style={{ textAlign: 'center', fontSize: 12.5 }}>
        Tap a task to see the graph, its transcript and its diff.
      </p>
    </div>
  );
}

function MobileTask({ t, run }: { t: Task; run: Run }) {
  if (t.state === 'escalated') {
    const held = run.tasks.filter((x) => x.waitingOn === t.id).map((x) => x.id);
    return (
      <li className="m-need">
        <Link
          to={`/runs/${run.id}/tasks/${t.id}`}
          className="m-task-link"
          aria-label={t.title}
        >
          <div
            className="row"
            style={{ fontSize: 12, color: 'var(--need-ink)' }}
          >
            <span className="mono" style={{ fontWeight: 600 }}>
              #{t.id}
            </span>
            <span style={{ fontWeight: 700 }}>Needs decision</span>
          </div>
          <div style={{ fontWeight: 600, marginTop: 2 }}>{t.title}</div>
          {held.length > 0 && (
            <div className="fg2" style={{ fontSize: 12.5, marginTop: 4 }}>
              Holding {joinIds(held, '#')}
            </div>
          )}
        </Link>
      </li>
    );
  }
  const running =
    t.state === 'running' || t.state === 'validating' || t.state === 'merging';
  const label = isWaiting(t)
    ? `Waiting on #${t.waitingOn ?? t.deps[0]}`
    : taskLook(t).label;
  const color = running
    ? 'var(--info)'
    : isWaiting(t)
      ? 'var(--need-ink)'
      : 'var(--fg3)';
  return (
    <li>
      <Link
        to={`/runs/${run.id}/tasks/${t.id}`}
        className="m-task-link"
        aria-label={t.title}
      >
        {running ? (
          <span
            className="live-dot"
            aria-hidden="true"
            style={{ marginTop: 7 }}
          />
        ) : isWaiting(t) ? (
          <Icon
            name="wait"
            size={14}
            style={{ color: 'var(--need-ink)', marginTop: 3 }}
          />
        ) : (
          <span
            aria-hidden="true"
            style={{
              width: 10,
              height: 10,
              borderRadius: '50%',
              border: '1.5px solid var(--fg3)',
              marginTop: 4,
              flex: 'none',
            }}
          />
        )}
        <div className="grow">
          <div className="row" style={{ fontSize: 12, gap: 8 }}>
            <span className="mono fg3">#{t.id}</span>
            <span style={{ color, fontWeight: 600 }}>{label}</span>
            {t.diff && (
              <span className="mono fg3" style={{ marginLeft: 'auto' }}>
                <span style={{ color: 'var(--ok)' }}>+{t.diff.added}</span>{' '}
                <span style={{ color: 'var(--err)' }}>−{t.diff.deleted}</span>
              </span>
            )}
          </div>
          <div className={running ? '' : 'fg2'} style={{ marginTop: 2 }}>
            {t.title}
          </div>
          {running && (
            <div className="mono fg3" style={{ fontSize: 12, marginTop: 2 }}>
              {t.step || label}
            </div>
          )}
        </div>
      </Link>
    </li>
  );
}

// Run page (brief §6.4): screens/Main.dc.html, RunStates.dc.html and RunMobile.dc.html.
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { toClientQuestion, useRunQuestions } from '../../api/questions';
import {
  useKnownRunTitle,
  useRun,
  useRunStream,
  toClientRun,
} from '../../api/runs';
import {
  autonomyLabel,
  isActive,
  isPaused,
  joinIds,
  PAUSED,
  runLook,
  currentPhase,
  phasesFor,
  prCountLabel,
  waitsBeforeWork,
} from '../../data/status';
import type { Question, Run } from '../../data/types';
import { Icon } from '../../components/Icon';
import { EngineGraph } from '../../components/EngineGraph';
import {
  DecisionRow,
  EmptyState,
  PhaseStrip,
  PrLink,
  prKey,
  SliceTag,
  PrStatus,
  ProviderChip,
  RunCompute,
  runTitleTransition,
  StatusPill,
} from '../../components/ui';
import { HoursBalanceMeter } from '../../components/HoursBalanceMeter';
import { useHoursBalance } from '../../api/usage';
import { NotFoundPage } from '../NotFound';
import { CancelRunConfirm } from './CancelRun';
import { celebrate } from './celebrate';
import {
  DeleteRunConfirm,
  ENDED_STATUSES,
  noPrReason,
  STOPPED_STATUSES,
} from './DeleteRun';
import { ActivityFeed } from './ActivityFeed';
import { DemoButton } from './DemoCard';
import { GitHubHoldBanner } from './GitHubHoldBanner';
import { RunStateCard } from './RunStateCard';
import { TaskPanel, type Tab as TaskTab } from './TaskPanel';
import { isBuiltinReviewer, ReviewerPanel } from './ReviewerPanel';
import { BaselineBadge } from './BaselineBadge';
import { useLayoutMode, useTwoColumn } from '../../layout/useLayoutMode';
import { useRunPageActions } from './useRunPageActions';
import { RunMobileSummary } from './RunMobileSummary';
import { SlicesSection } from './SlicesSection';
import { TasksPopover } from './TasksPopover';
import { useComputeNow } from './useComputeNow';
import './RunPage.css';

export function RunPage() {
  const { runId } = useParams();
  // The run updates live from its event stream.
  useRunStream(runId, true);
  return <LoadedRun runId={runId} />;
}

const NO_COMPUTE = { usedMs: 0, counting: false };

/** A real run from `GET /api/v1/runs/:runId`, kept current by `useRunStream`. */
function LoadedRun({ runId }: { runId: string | undefined }) {
  const { data, isLoading, error } = useRun(runId);
  const compute = useComputeNow(data?.run.compute ?? NO_COMPUTE);
  const mapped = useMemo(() => (data ? toClientRun(data.run) : null), [data]);
  const run = useMemo(
    () => (mapped ? { ...mapped, compute } : null),
    [mapped, compute],
  );
  const needsInput = Boolean(data?.run.needsInput);
  const questionsQuery = useRunQuestions(runId, { enabled: needsInput });
  const questions = useMemo(
    () =>
      needsInput
        ? (questionsQuery.data?.questions ?? [])
            .filter((x) => x.status === 'open')
            .map((x) => toClientQuestion(x))
        : [],
    [questionsQuery.data, needsInput],
  );
  const knownTitle = useKnownRunTitle(runId);
  if (isLoading) {
    return (
      <div className="page" role="status">
        {/* Opened from the list: its title is already here, where the header will be. */}
        {knownTitle && (
          <div className="run-head-text">
            <span className="run-crumb fg3">Runs</span>
            <strong className="page-title" style={runTitleTransition(runId!)}>
              {knownTitle}
            </strong>
          </div>
        )}
        <span className="fg3">Loading run…</span>
      </div>
    );
  }
  if (error?.status === 404) return <NotFoundPage />;
  if (error || !data || !run) {
    return (
      <div className="page" role="alert">
        {error?.message ?? "Couldn't load the run."}
      </div>
    );
  }
  return <RunPageView key={run.id} run={run} questions={questions} />;
}

/** The run page's view: the run (with its slices, tasks, PRs and demo) and its open questions. */
export function RunPageView({
  run,
  questions,
}: {
  run: Run;
  /** The run's open questions, oldest first. */
  questions: Question[];
}) {
  return <RunPageBody run={run} questions={questions} />;
}

function RunPageBody({ run, questions }: { run: Run; questions: Question[] }) {
  const q = questions[0];
  const look = runLook(run, questions.length > 0);
  const mobile = useLayoutMode() === 'phone';
  const twoColumn = useTwoColumn();
  // Lifted so the panel's tab survives a layout-mode change (the panel remounts under another parent).
  const [panelTab, setPanelTab] = useState<TaskTab>('sum');
  const phases = phasesFor();
  const openApproval = questions.find((x) => x.kind === 'approval');
  // Once answered it isn't open any more, but its card says what was sent until the run moves on.
  const [lastApproval, setLastApproval] = useState<Question>();
  if (openApproval && openApproval.id !== lastApproval?.id)
    setLastApproval(openApproval);
  // The run moved on: a later question must not bring the old approval back.
  if (lastApproval && run.status !== 'waiting_for_you' && !openApproval)
    setLastApproval(undefined);
  const approval =
    openApproval ??
    (run.status === 'waiting_for_you' && !q ? lastApproval : undefined);
  const phase = currentPhase(run, phases, Boolean(approval));
  const active = isActive(run.status);
  const [cancelAsk, setCancelAsk] = useState(false);
  const [deleteAsk, setDeleteAsk] = useState(false);
  const ended = ENDED_STATUSES.includes(run.status);
  // The account's hours left, shared by all its runs: shown beside this run's compute
  // while the run is still going.
  const { data: hours } = useHoursBalance({ enabled: !ended });
  const dailyHours = !ended ? hours : undefined;

  // The graph is read-only, so the panel follows the run: what needs you, else what's running,
  // else what's next, else the last task.
  const [pinned, setPinned] = useState<Pin | null>(null);
  const auto =
    run.tasks.find((t) => t.state === 'escalated') ??
    run.tasks.find((t) =>
      ['running', 'validating', 'merging'].includes(t.state),
    ) ??
    run.tasks.find((t) => t.state === 'not_started') ??
    run.tasks[run.tasks.length - 1];
  const pinnedTask =
    pinned?.kind === 'task'
      ? run.tasks.find((t) => t.id === pinned.taskId)
      : undefined;
  const pinnedReviewer =
    pinned?.kind === 'reviewer' ? findReviewer(run, pinned) : null;
  // A pin whose task or reviewer is gone falls back to the automatic panel.
  const selected = pinnedTask ?? auto;
  const hasPin = !!pinnedTask || !!pinnedReviewer;
  const selectTask = (id: number | string) =>
    setPinned({ kind: 'task', taskId: Number(id) });
  const selectReviewer = (sel: {
    repo: string;
    reviewerId: string;
    sliceSeq?: number;
  }) => setPinned({ kind: 'reviewer', ...sel });
  const graphSelectedId = pinnedTask
    ? String(pinnedTask.id)
    : pinnedReviewer &&
        pinned?.kind === 'reviewer' &&
        pinned.sliceSeq === undefined
      ? pinnedReviewer.graphId
      : undefined;

  useEffect(() => {
    document.title = `${run.title} · gx Cloud`;
  }, [run.title]);

  // Only for a run seen going and then done, never for one opened when it was over.
  const wasActive = useRef(active);
  useEffect(() => {
    if (wasActive.current && run.status === 'done')
      celebrate(
        document.getElementById('run-graph') ?? document.querySelector('main'),
      );
    wasActive.current = active;
  }, [run.status, active]);

  // A sliced run shows its slice forest in place of the task graph, as soon as it's planned.
  const slices = run.slices?.length ? run.slices : null;
  const prLabel = prCountLabel(run);
  // Before any task started there is nothing to show beyond the plan itself.
  const beforeWork = waitsBeforeWork(run);
  const showGraph = !slices && run.tasks.length > 0 && !beforeWork;
  const doneCount = run.tasks.filter((t) => t.state === 'merged').length;
  const decided = run.decisions.filter((d) => d.by !== 'open').length;
  const open = run.decisions.length - decided;
  const questionHref = q ? `/runs/${run.id}/questions/${q.id}` : undefined;

  const cancellable =
    (active || run.status === 'waiting_for_github') &&
    run.status !== 'opening_prs';
  useRunPageActions({
    cancellable,
    ended,
    questionHref,
    onCancel: () => setCancelAsk(true),
    onDelete: () => setDeleteAsk(true),
  });

  const graphCard = (
    <section
      aria-labelledby="graphTitle"
      id="run-graph"
      className="card run-main"
    >
      <div className="card-h">
        <h2 id="graphTitle">
          Task graph{' '}
          <span className="sub">
            · {doneCount} / {run.tasks.length} tasks done
          </span>
        </h2>
        <Legend />
        <TasksPopover title="Tasks" tasks={run.tasks} />
      </div>
      <EngineGraph
        tasks={run.tasks}
        repos={run.repos}
        selectedId={graphSelectedId}
        onSelectTask={selectTask}
        onSelectReviewer={selectReviewer}
      />
      <p
        style={{
          marginTop: 'auto',
          padding: '12px 20px',
          fontSize: 12.5,
        }}
        className="fg3"
      >
        {graphNote(run)}
      </p>
    </section>
  );
  const taskAside = (
    <aside
      id="task-panel"
      aria-label="Task details"
      className={`card run-side run-side-fit${hasPin ? ' run-side-pinned' : ''}`}
    >
      {hasPin && (
        <div className="card-b run-pin-row">
          <button
            type="button"
            className="link-btn"
            style={{
              background: 'none',
              border: 0,
              padding: 0,
              font: 'inherit',
              color: 'var(--accent)',
              textDecoration: 'underline',
              cursor: 'pointer',
            }}
            onClick={() => setPinned(null)}
          >
            Follow the run
          </button>
        </div>
      )}
      {pinnedReviewer ? (
        <ReviewerPanel
          reviewer={pinnedReviewer.reviewer}
          builtin={isBuiltinReviewer(pinnedReviewer.reviewer.id)}
          result={pinnedReviewer.result}
          nodeStatus={pinnedReviewer.nodeStatus}
          repo={pinnedReviewer.repo}
          multiRepo={run.repos.length > 1}
          repoSettingsPath={pinnedReviewer.repoSettingsPath}
        />
      ) : selected ? (
        <TaskPanel
          task={selected}
          run={run}
          questionHref={questionHref}
          tab={panelTab}
          onTab={setPanelTab}
        />
      ) : (
        <div className="card-b fg3">Select a task to see its details.</div>
      )}
    </aside>
  );
  const needBanner = (
    <>
      {q && (
        <section aria-live="polite" className="banner-need run-desktop">
          <Icon
            name="alert"
            size={20}
            strokeWidth={2.2}
            style={{ color: 'var(--need)' }}
          />
          <p style={{ flex: '1 1 320px' }}>
            <strong>
              {questions.length} question
              {questions.length > 1 ? 's need' : ' needs'} your answer
            </strong>
            <span className="fg2">
              {' '}
              {q.taskId > 0 && <>· Task #{q.taskId} </>}· expires in{' '}
              <span
                className="mono"
                style={{ fontWeight: 600, color: 'var(--need-ink)' }}
              >
                {q.expiresIn}
              </span>
              {q.blocks.length > 0 && (
                <>
                  {' '}
                  · blocks {q.blocks.length === 1 ? 'task' : 'tasks'}{' '}
                  {joinIds(q.blocks)}
                </>
              )}
            </span>
          </p>
          <Link to={questionHref!} className="btn btn-need page-action-inline">
            Answer <Icon name="arrowRight" size={16} strokeWidth={2.2} />
          </Link>
        </section>
      )}
    </>
  );
  const holdBanner = (
    <>
      <GitHubHoldBanner run={run} className="run-desktop" />
    </>
  );
  // The run's demo opens in a modal from a button in the header (`#demo` opens it too).
  // On a phone the summary has the button, so `#demo` stays one element.
  const demoBlock = !mobile &&
    (run.status === 'done' || run.status === 'opening_prs') &&
    run.demo && <DemoButton runId={run.id} demo={run.demo} />;
  const headerBlock = (
    <>
      {/* Header */}
      <section
        id="run-header"
        className="row wrap run-desktop"
        style={{
          gap: '16px 32px',
          alignItems: 'flex-start',
          justifyContent: 'space-between',
        }}
      >
        <div className="run-head-text">
          <nav aria-label="Breadcrumb" className="run-crumb fg3">
            <Link to="/runs" viewTransition>
              Runs
            </Link>{' '}
            / <span className="mono">{run.id}</span>
          </nav>
          <h1 className="page-title" style={runTitleTransition(run.id)}>
            {run.title}
          </h1>
          <div className="row wrap run-facts">
            <StatusPill look={look} />
            <ProviderChip provider={run.provider} />
            {prLabel && <span className="pill tone-neu">{prLabel}</span>}
            {run.status === 'failed' && run.refunded && (
              <span className="pill tone-neu">Refunded</span>
            )}
            {isPaused(run) && <StatusPill look={PAUSED} />}
            {!mobile && <BaselineBadge run={run} />}
          </div>
          <dl className="row wrap run-meta">
            <div className="row">
              <dt className="fg3">Repos</dt>
              <dd className="row wrap" style={{ margin: 0, gap: 6 }}>
                {run.repos.map((r) => (
                  <span key={r.name} className="chip">
                    {r.name} ← {r.base}
                  </span>
                ))}
              </dd>
            </div>
            <div className="row">
              <dt className="fg3">Branch</dt>
              <dd className="mono" style={{ margin: 0 }}>
                {run.branch}
              </dd>
            </div>
            <div className="row">
              <dt className="fg3">Autonomy</dt>
              <dd style={{ margin: 0 }}>{autonomyLabel(run.autonomy)}</dd>
            </div>
            <div className="row">
              <dt className="fg3">Started</dt>
              <dd style={{ margin: 0 }}>{run.startedAt}</dd>
            </div>
          </dl>
        </div>
        <div className="row wrap" style={{ gap: 16 }}>
          {demoBlock}
          <RunCompute
            usedMin={run.compute.usedMin}
            counting={run.compute.counting}
          />
          {dailyHours && (
            <div className="run-daily-hours">
              <HoursBalanceMeter hours={dailyHours} compact />
            </div>
          )}
          {/* While the PRs are being opened there's nothing left to cancel; a run waiting
              for GitHub can still be cancelled (run-retry PRD §4). */}
          {(active || run.status === 'waiting_for_github') &&
            run.status !== 'opening_prs' &&
            !cancelAsk && (
              <button
                type="button"
                className="btn page-action-inline"
                onClick={() => setCancelAsk(true)}
              >
                Cancel run
              </button>
            )}
          {ended && !deleteAsk && (
            <button
              type="button"
              className="btn page-action-inline"
              onClick={() => setDeleteAsk(true)}
            >
              Delete run
            </button>
          )}
        </div>
      </section>
    </>
  );
  const confirms = (
    <>
      {cancelAsk && (
        <CancelRunConfirm run={run} real onClose={() => setCancelAsk(false)} />
      )}
      {deleteAsk && (
        <DeleteRunConfirm run={run} real onClose={() => setDeleteAsk(false)} />
      )}
    </>
  );
  const phaseBlock = (
    <>
      <div className="run-desktop">
        <PhaseStrip
          phases={phases}
          current={phase.index}
          currentLabel={phase.label}
          stopped={STOPPED_STATUSES.includes(run.status)}
          waiting={look.tone === 'need'}
        />
      </div>
    </>
  );
  const stateBlock = (
    <>
      <RunStateCard
        run={run}
        questionHref={questionHref}
        question={q}
        approval={approval}
      />
    </>
  );
  const activityBlock = (
    <>
      {!mobile && (
        <div id="activity" className="run-desktop">
          <ActivityFeed run={run} />
        </div>
      )}
    </>
  );
  const decPrBlock = (
    <>
      {(run.tasks.length > 0 || run.prs.length > 0) &&
        !beforeWork && (
          <div className="run-split run-desktop">
            <section
              id="decisions"
              aria-labelledby="decTitle"
              className="card run-main"
            >
              <div className="card-h">
                <h2 id="decTitle">
                  Decisions{' '}
                  <span className="sub">
                    · {decided} made{open ? `, ${open} open` : ''}
                  </span>
                </h2>
              </div>
              {run.decisions.length ? (
                <ul className="list">
                  {run.decisions.map((d, i) => (
                    <DecisionRow key={`${d.taskId}-${i}`} d={d} />
                  ))}
                </ul>
              ) : (
                <div className="card-b">
                  <EmptyState title="No decisions yet">
                    Escalations and how they were resolved show up here.
                  </EmptyState>
                </div>
              )}
            </section>
            <section
              id="prs"
              aria-labelledby="prTitle"
              className="card run-side"
            >
              <div className="card-h">
                <h2 id="prTitle">Pull requests</h2>
              </div>
              {run.prs.length ? (
                <ul className="list">
                  {run.prs.map((pr) => (
                    <li
                      key={prKey(pr)}
                      className="row"
                      style={{ gap: 12, padding: '14px 20px' }}
                    >
                      <Icon
                        name="pr"
                        size={16}
                        style={{ color: 'var(--fg3)' }}
                      />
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
                <p className="card-b fg3" style={{ fontSize: 13 }}>
                  No pull requests were opened.
                </p>
              )}
            </section>
          </div>
        )}
    </>
  );

  if (twoColumn)
    return (
      <div className="page">
        <div className="split-fold">
          <div className="fold-content run-col">
            {headerBlock}
            {phaseBlock}
            {showGraph && graphCard}
            {slices && (
              <SlicesSection
                run={run}
                slices={slices}
                pin={pinned}
                onSelectTask={selectTask}
                onSelectReviewer={selectReviewer}
              />
            )}
            {decPrBlock}
          </div>
          <div className="fold-controls run-col">
            {needBanner}
            {holdBanner}
            {stateBlock}
            {(showGraph ||
              (slices &&
                !beforeWork &&
                (selected || hasPin))) &&
              taskAside}
            {activityBlock}
          </div>
        </div>
        {confirms}
      </div>
    );

  return (
    <div className="page">
      {needBanner}
      {holdBanner}
      {headerBlock}
      {confirms}
      {phaseBlock}
      {stateBlock}
      {!mobile && activityBlock}
      {showGraph && (
        <div className="run-split run-desktop">
          {graphCard}
          {taskAside}
        </div>
      )}
      {slices && (
        <div className="run-split run-desktop">
          <SlicesSection
            run={run}
            slices={slices}
            pin={pinned}
            onSelectTask={selectTask}
            onSelectReviewer={selectReviewer}
          />
          {!beforeWork &&
            (selected || hasPin) &&
            taskAside}
        </div>
      )}
      {decPrBlock}
      <RunMobileSummary
        run={run}
        look={look}
        questions={questions}
        dailyHours={dailyHours}
      />
    </div>
  );
}

export type Pin =
  | { kind: 'task'; taskId: number }
  | { kind: 'reviewer'; repo: string; reviewerId: string; sliceSeq?: number };

/** The reviewer a pin points at, with its result and node status; null when it can't be found. */
function findReviewer(run: Run, pin: Extract<Pin, { kind: 'reviewer' }>) {
  const index = run.repos.findIndex((r) => r.name === pin.repo);
  const runRepo = run.repos[index];
  if (!runRepo) return null;
  let reviewers = runRepo.reviewers;
  let reviewResults = runRepo.reviewResults;
  let graph = runRepo.engineGraph;
  if (pin.sliceSeq !== undefined) {
    const entry = run.slices
      ?.find((s) => s.seq === pin.sliceSeq)
      ?.engineGraphs.find((g) => g.repo === pin.repo);
    if (!entry) return null;
    reviewers = entry.reviewers;
    reviewResults = entry.reviewResults;
    graph = entry.graph;
  }
  const reviewer = reviewers?.find((r) => r.id === pin.reviewerId);
  if (!reviewer) return null;
  return {
    reviewer,
    repo: pin.repo,
    result: reviewResults?.find((r) => r.id === pin.reviewerId) ?? null,
    nodeStatus: graph?.nodes.find((n) => n.id === reviewer.nodeId)?.status,
    repoSettingsPath: runRepo.repoSettingsPath ?? `/settings/repos/${pin.repo}`,
    graphId: `r${runRepo.position ?? index}:${reviewer.nodeId}`,
  };
}

function graphNote(run: Run) {
  const esc = run.tasks.find((t) => t.state === 'escalated');
  if (esc) {
    const moving = run.tasks
      .filter((t) => t.state === 'running' || t.state === 'not_started')
      .map((t) => `#${t.id}`);
    return `Only the branch under #${esc.id} is paused${
      moving.length
        ? `; ${joinIds(
            moving.map((m) => Number(m.slice(1))),
            '#',
          )} keep running`
        : ''
    }.`;
  }
  if (run.status === 'done')
    return `All ${run.tasks.length} tasks merged into ${run.branch}.`;
  return 'Updates arrive live.';
}

function Legend() {
  const item = (swatch: React.ReactNode, label: string) => (
    <li className="row" style={{ gap: 6 }}>
      {swatch}
      {label}
    </li>
  );
  const sq = (style: React.CSSProperties) => (
    <span
      aria-hidden="true"
      style={{
        width: 8,
        height: 8,
        borderRadius: 2,
        boxSizing: 'border-box',
        ...style,
      }}
    />
  );
  return (
    <ul
      aria-label="Legend"
      className="list row wrap fg3"
      style={{ gap: 14, fontSize: 12.5 }}
    >
      {item(sq({ background: 'var(--ok)' }), 'merged')}
      {item(
        sq({
          borderRadius: '50%',
          border: '2px solid var(--accent)',
          borderLeftColor: 'transparent',
        }),
        'running',
      )}
      {item(sq({ background: 'var(--need)' }), 'needs decision')}
      {item(sq({ border: '1.5px solid var(--fg3)' }), 'waiting · not started')}
    </ul>
  );
}

// The Slices section of a sliced run (stacked-slices PRD §7.8): the slice forest in place of the
// flat task graph. Each slice shows `<seq>. <title>` and its state; once it started, a Tasks popover
// (its summary and tasks), its demo button, its PR per repo once open and one engine graph per repo
// it touches. A slice that hasn't started shows only its name and "Not started". Children are
// indented under their parent.
import type { SliceView } from '@graph-execution-cloud/contracts';
import { EngineGraph } from '../../components/EngineGraph';
import { PrLink, PrStatus, StatusPill } from '../../components/ui';
import { sliceLook, WAITING_FOR_SANDBOX, waitsBeforeWork } from '../../data/status';
import { ENDED_STATUSES } from './DeleteRun';
import type { Run } from '../../data/types';
import type { Pin } from './RunPage';
import { DemoButton, sliceDemoVideoUrl } from './DemoCard';
import { FailureCause } from './FailureCause';
import { GITHUB_RETRYING_TEXT } from './GitHubHoldBanner';
import { TasksPopover } from './TasksPopover';

/** `Skipped: slice <n> didn't finish.`: the slice named in the reason, else its parent. */
export function skippedText(slice: SliceView): string {
  const named = /^slice (\d+) didn['’]t finish/i.exec(slice.reason ?? '');
  const n = named ? Number(named[1]) : slice.parentSeq;
  return n === null
    ? `Skipped: ${slice.reason ?? 'a slice it builds on didn’t finish.'}`
    : `Skipped: slice ${n} didn't finish.`;
}

/** The slices as a forest: the roots, and each slice's children, in `seq` order. */
function forest(slices: SliceView[]) {
  const seqs = new Set(slices.map((s) => s.seq));
  // A parent the run doesn't have (it shouldn't happen) makes the slice a root.
  const roots = slices.filter(
    (s) => s.parentSeq === null || !seqs.has(s.parentSeq),
  );
  const childrenOf = (seq: number) =>
    slices.filter((s) => s.parentSeq === seq && s.seq !== seq);
  return { roots, childrenOf };
}

export function SlicesSection({
  run,
  slices,
  pin = null,
  onSelectTask,
  onSelectReviewer,
}: {
  run: Run;
  slices: SliceView[];
  pin?: Pin | null;
  onSelectTask?: Handlers['onSelectTask'];
  onSelectReviewer?: Handlers['onSelectReviewer'];
}) {
  const { roots, childrenOf } = forest(slices);
  const passed = slices.filter((s) => s.state === 'passed').length;
  const seen = new Set<number>();
  const branch = (list: SliceView[], depth: number) => {
    const fresh = list.filter((s) => !seen.has(s.seq));
    fresh.forEach((s) => seen.add(s.seq));
    if (fresh.length === 0) return null;
    return (
      <ul className={`slice-tree${depth > 0 ? ' slice-children' : ''}`}>
        {fresh.map((s) => (
          <li key={s.seq} className="slice-node" data-slice={s.seq}>
            <SliceCard
              run={run}
              slice={s}
              pin={pin}
              onSelectTask={onSelectTask}
              onSelectReviewer={onSelectReviewer}
            />
            {branch(childrenOf(s.seq), depth + 1)}
          </li>
        ))}
      </ul>
    );
  };
  return (
    <section
      id="slices"
      aria-labelledby="slicesTitle"
      className="card run-main slices-card"
    >
      <div className="card-h">
        <h2 id="slicesTitle">
          Slices{' '}
          <span className="sub">
            · {passed} / {slices.length} passed
          </span>
        </h2>
      </div>
      <div className="card-b">{branch(roots, 0)}</div>
    </section>
  );
}

type Handlers = Pick<
  React.ComponentProps<typeof EngineGraph>,
  'onSelectTask' | 'onSelectReviewer'
>;

function SliceCard({
  run,
  slice,
  pin,
  onSelectTask,
  onSelectReviewer,
}: {
  run: Run;
  slice: SliceView;
  pin: Pin | null;
} & Handlers) {
  const titleId = `slice-${slice.seq}-title`;
  const tasks = run.tasks.filter((t) => slice.tasks.includes(t.id));
  const openPrs = slice.prs.filter((p) => p.url);
  const failedTasks =
    slice.state === 'failed' ? tasks.filter((t) => t.state === 'not_done') : [];
  const failure = slice.failureReason ?? slice.reason;
  const notStarted = slice.state === 'pending';
  // One graph per repo the slice touches, once it has started.
  const showGraphs =
    !waitsBeforeWork(run) &&
    !notStarted &&
    slice.state !== 'skipped' &&
    tasks.length > 0;
  return (
    <article
      className={`slice${notStarted ? ' slice-pending' : ''}`}
      aria-labelledby={titleId}
    >
      <header className="row wrap" style={{ gap: 10 }}>
        <h3 id={titleId} className="grow slice-title">
          {slice.seq}. {slice.title}
        </h3>
        {!notStarted && (
          <TasksPopover
            title={`Slice ${slice.seq} tasks`}
            tasks={tasks}
            summary={slice.summary}
          />
        )}
        {!notStarted && slice.demo && (
          <DemoButton
            runId={run.id}
            demo={slice.demo}
            anchorId={`demo-s${slice.seq}`}
            title={`Slice ${slice.seq} demo`}
            videoUrl={(n) => sliceDemoVideoUrl(run.id, slice.seq, n)}
          />
        )}
        {notStarted ? (
          <span className="pill tone-neu pill-sm">Not started</span>
        ) : (
          <StatusPill look={sliceLook(slice.state, ENDED_STATUSES.includes(run.status))} small />
        )}
      </header>
      {slice.waitingForSandbox && (
        <p className="fg2 slice-note" role="status">
          {WAITING_FOR_SANDBOX}
        </p>
      )}
      {slice.state === 'skipped' && (
        <p className="fg2 slice-note">{skippedText(slice)}</p>
      )}
      {slice.prs.some((p) => p.publishState === 'retrying') && (
        <p className="fg2 slice-note" role="status">
          {GITHUB_RETRYING_TEXT}
        </p>
      )}
      {slice.state === 'failed' && failure && (
        <p className="fg2 slice-note">{failure}</p>
      )}
      {failedTasks.length > 0 && (
        <ul
          className="mini-list failure-list"
          aria-label={`Slice ${slice.seq} failed tasks`}
        >
          {failedTasks.map((t) => (
            <li key={t.id}>
              <FailureCause task={t} prefix={`T${t.id}: `} />
            </li>
          ))}
        </ul>
      )}

      {openPrs.length > 0 && (
        <ul
          className="mini-list"
          aria-label={`Slice ${slice.seq} pull requests`}
        >
          {openPrs.map((p) => (
            <li key={p.repo}>
              <span className="mono grow" style={{ fontSize: 13 }}>
                {p.repo}{' '}
                <PrLink
                  pr={{
                    repo: p.repo,
                    number: p.number ?? undefined,
                    url: p.url ?? undefined,
                  }}
                />
              </span>
              <PrStatus status={p.state ?? 'pending'} />
            </li>
          ))}
        </ul>
      )}

      {showGraphs &&
        slice.prs.map((p) => {
          const repo = run.repos.find((r) => r.name === p.repo);
          const graph =
            slice.engineGraphs.find((g) => g.repo === p.repo)?.graph ?? null;
          const entry = slice.engineGraphs.find((g) => g.repo === p.repo);
          const own = tasks.filter(
            (t) => t.repo === undefined || t.repo === p.repo,
          );
          let selectedId: string | undefined;
          if (pin?.kind === 'task') {
            if (own.some((t) => t.id === pin.taskId))
              selectedId = String(pin.taskId);
          } else if (
            pin?.kind === 'reviewer' &&
            pin.sliceSeq === slice.seq &&
            pin.repo === p.repo
          ) {
            const nodeId = entry?.reviewers.find(
              (r) => r.id === pin.reviewerId,
            )?.nodeId;
            if (nodeId) selectedId = `r${repo?.position ?? 0}:${nodeId}`;
          }
          return (
            <div
              key={p.repo}
              className="slice-graph"
              aria-label={`Slice ${slice.seq} graph on ${p.repo}`}
              role="group"
            >
              {slice.prs.length > 1 && (
                <div className="mono fg3 slice-graph-h">{p.repo}</div>
              )}
              <EngineGraph
                tasks={own}
                repos={[
                  {
                    name: p.repo,
                    base: repo?.base ?? '',
                    position: repo?.position,
                    engineGraph: graph,
                    reviewers: entry?.reviewers,
                    reviewResults: entry?.reviewResults,
                    repoSettingsPath: repo?.repoSettingsPath,
                  },
                ]}
                sliceSeq={slice.seq}
                selectedId={selectedId}
                onSelectTask={onSelectTask}
                onSelectReviewer={onSelectReviewer}
                height={220}
              />
            </div>
          );
        })}
    </article>
  );
}

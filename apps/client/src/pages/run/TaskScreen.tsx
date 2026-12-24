// Full-screen task view for the phone and one-column layouts (run-redesign R17):
// the graph with the task highlighted, then its Summary / Transcript / Diff tabs and its decisions.
import { useEffect, useMemo } from 'react';
import { Navigate, useLocation, useNavigate, useParams } from 'react-router';
import { toClientQuestion, useRunQuestions } from '../../api/questions';
import { toClientRun, useRun, useRunStream } from '../../api/runs';
import { Icon } from '../../components/Icon';
import { TaskGraph } from '../../components/TaskGraph';
import { DecisionRow, EmptyState } from '../../components/ui';
import { useLayoutMode, useTwoColumn } from '../../layout/useLayoutMode';
import { NotFoundPage } from '../NotFound';
import { TaskPanel } from './TaskPanel';
import './RunPage.css';

/** The phone and one-column layouts; wide layouts keep the run page's side panel. */
function useOneColumn(): boolean {
  const mode = useLayoutMode();
  const twoColumn = useTwoColumn();
  return mode === 'phone' || (mode === 'rail' && !twoColumn);
}

export function TaskScreen() {
  const { runId, seq } = useParams();
  const oneColumn = useOneColumn();
  useRunStream(oneColumn ? runId : undefined, true);
  if (!oneColumn) return <Navigate to={`/runs/${runId}`} replace />;
  return <LoadedTask runId={runId!} seq={Number(seq)} />;
}

function LoadedTask({ runId, seq }: { runId: string; seq: number }) {
  const navigate = useNavigate();
  const location = useLocation();
  const { data, isLoading, error } = useRun(runId);
  const run = useMemo(() => (data ? toClientRun(data.run) : null), [data]);
  const needsInput = Boolean(data?.run.needsInput);
  const questionsQuery = useRunQuestions(runId, { enabled: needsInput });
  const task = run?.tasks.find((t) => t.id === seq);

  useEffect(() => {
    if (run && task) document.title = `${task.title} · ${run.title} · gx Cloud`;
  }, [run, task]);

  if (isLoading) {
    return (
      <div className="page" role="status">
        Loading task…
      </div>
    );
  }
  if (error?.status === 404) return <NotFoundPage />;
  if (error || !run) {
    return (
      <div className="page" role="alert">
        {error?.message ?? "Couldn't load the run."}
      </div>
    );
  }
  if (!task) return <NotFoundPage />;

  const runHref = `/runs/${run.id}`;
  // Back to where the user came from (the summary), or to the run when opened directly.
  const back = () =>
    location.key !== 'default' ? navigate(-1) : navigate(runHref);
  const open = needsInput
    ? (questionsQuery.data?.questions ?? [])
        .filter((x) => x.status === 'open')
        .map((x) => toClientQuestion(x))
    : [];
  const q = open.find((x) => x.taskId === task.id) ?? open[0];
  const questionHref = q ? `/runs/${run.id}/questions/${q.id}` : undefined;
  const decisions = run.decisions.filter((d) => d.taskId === task.id);

  return (
    <div className="task-screen">
      <header className="row task-screen-head">
        <button
          type="button"
          className="task-screen-back"
          aria-label="Back"
          onClick={back}
        >
          <Icon
            name="chevronRight"
            size={20}
            style={{ transform: 'rotate(180deg)' }}
          />
        </button>
        <h1 className="task-screen-title">
          <span className="mono fg3">#{task.id}</span> {task.title}
        </h1>
      </header>

      <section aria-label="Task graph" className="card">
        <TaskGraph
          tasks={run.tasks}
          selectedId={task.id}
          height={240}
          onSelect={(id) =>
            id !== task.id &&
            navigate(`${runHref}/tasks/${id}`, { replace: true })
          }
        />
      </section>

      <section aria-label="Task details" className="card">
        <TaskPanel
          key={task.id}
          task={task}
          run={run}
          questionHref={questionHref}
        />
      </section>

      <section aria-labelledby="tsDecisions" className="card">
        <div className="card-h">
          <h2 id="tsDecisions">Decisions</h2>
        </div>
        {decisions.length ? (
          <ul className="list">
            {decisions.map((d, i) => (
              <DecisionRow key={`${d.taskId}-${i}`} d={d} />
            ))}
          </ul>
        ) : (
          <div className="card-b">
            <EmptyState title="No decisions yet">
              Escalations of this task and how they were resolved show up here.
            </EmptyState>
          </div>
        )}
      </section>
    </div>
  );
}

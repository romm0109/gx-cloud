// Why a task failed (run-retry PRD §7.3): the engine's failure summary, shown on a failed slice
// and in a `not_done` task's panel.
import type { Task } from '../../data/types';

export const NO_CAUSE = "The engine didn't say why.";

/** A failed task's cause, or that the engine didn't say. */
export function FailureCause({
  task,
  prefix,
}: {
  task: Pick<Task, 'id' | 'failureCause'>;
  /** Shown before the cause (`T3: `), on a slice's list of failed tasks. */
  prefix?: string;
}) {
  return (
    <span className="failure-cause">
      <span className="failure-cause-text">
        {prefix && <span className="mono fg3">{prefix}</span>}
        {task.failureCause ?? NO_CAUSE}
      </span>
    </span>
  );
}

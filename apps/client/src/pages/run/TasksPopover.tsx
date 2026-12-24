import { Icon } from '../../components/Icon';
import { Popover } from '../../components/ui';
import { taskLook } from '../../data/status';
import type { Task } from '../../data/types';

/**
 * An "N tasks" button whose popover lists the tasks (number, title, state), with an optional
 * summary above them. Used by the task graph's header and each slice's.
 */
export function TasksPopover({
  title,
  tasks,
  summary,
}: {
  /** The popover's title, which also names its list. */
  title: string;
  tasks: Task[];
  summary?: string | null;
}) {
  if (tasks.length === 0) return null;
  return (
    <Popover
      title={title}
      trigger={
        <button type="button" className="pop-trigger">
          <Icon name="list" size={13} strokeWidth={2.2} />
          {tasks.length} {tasks.length === 1 ? 'task' : 'tasks'}
          <Icon name="chevronDown" size={12} strokeWidth={2.4} className="pop-trigger-caret" />
        </button>
      }
    >
      {summary && (
        <p className="fg2" style={{ margin: '0 0 10px', fontSize: 13 }}>
          {summary}
        </p>
      )}
      <ol className="mini-list" aria-label={title}>
        {tasks.map((t) => (
          <li key={t.id}>
            <span className="mono fg3" style={{ width: 20 }}>
              {t.id}
            </span>
            <span className="grow">{t.title}</span>
            <span className="fg3" style={{ fontSize: 12 }}>
              {taskLook(t).label}
            </span>
          </li>
        ))}
      </ol>
    </Popover>
  );
}

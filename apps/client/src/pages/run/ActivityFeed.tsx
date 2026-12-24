// What the run is doing, in plain sentences: the workspace starting, setup, planning, the agents,
// the pull requests. The latest line of an active run is "now"; the rest are done. Only the latest
// line shows at first; "Show last 5" and then "Show all" open the rest, "Collapse" closes them.
import { useState } from 'react';
import { Icon } from '../../components/Icon';
import type { Run } from '../../data/types';
import { isActive } from '../../data/status';

/** How many lines "Show last N" shows. */
export const ACTIVITY_RECENT = 5;

type Size = 'current' | 'recent' | 'all';

function time(at: string): string {
  return new Date(at).toLocaleTimeString([], {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
}

export function ActivityFeed({ run }: { run: Run }) {
  const [size, setSize] = useState<Size>('current');
  const items = run.activity ?? [];
  if (items.length === 0) return null;
  const active = isActive(run.status);
  const count = size === 'all' ? items.length : size === 'recent' ? ACTIVITY_RECENT : 1;
  const shown = items.slice(-count);
  const last = items[items.length - 1]!;
  // The next step out: the last 5 (when there are more than one), then all (when there are more).
  const next: { size: Size; label: string } | null =
    shown.length >= items.length
      ? null
      : size === 'current' && items.length > 1 && items.length > ACTIVITY_RECENT
        ? { size: 'recent', label: `Show last ${ACTIVITY_RECENT}` }
        : { size: 'all', label: `Show all ${items.length}` };
  const btn = { height: 28, fontSize: 12.5 };

  return (
    <section aria-labelledby="activityTitle" className="card">
      <div className="card-h">
        <h2 id="activityTitle">Activity</h2>
        <div className="row" style={{ gap: 4 }}>
          {next && (
            <button
              type="button"
              className="btn btn-ghost"
              style={btn}
              onClick={() => setSize(next.size)}
            >
              {next.label}
            </button>
          )}
          {size !== 'current' && (
            <button
              type="button"
              className="btn btn-ghost"
              style={btn}
              onClick={() => setSize('current')}
            >
              Collapse
            </button>
          )}
        </div>
      </div>
      <ol style={{ margin: 0, padding: 0, listStyle: 'none' }}>
        {shown.map((item, i) => {
          const now = active && item === last;
          return (
            <li
              key={`${item.at}-${i}`}
              className="row"
              style={{ gap: 10, padding: '0 20px 14px', fontSize: 13.5 }}
            >
              <span
                aria-hidden="true"
                style={{
                  display: 'inline-flex',
                  color: now ? 'var(--accent)' : 'var(--fg3)',
                }}
              >
                {now ? (
                  <Icon
                    name="run"
                    size={14}
                    strokeWidth={2.4}
                    className="spin"
                  />
                ) : (
                  <Icon name="check" size={14} strokeWidth={2.4} />
                )}
              </span>
              <span
                className={now ? 'grow' : 'grow fg2'}
                style={now ? { fontWeight: 500 } : undefined}
              >
                {item.message}
                {now && <span className="sr-only"> (in progress)</span>}
              </span>
              <time
                className="mono fg3"
                dateTime={item.at}
                style={{ fontSize: 12 }}
              >
                {time(item.at)}
              </time>
            </li>
          );
        })}
      </ol>
    </section>
  );
}

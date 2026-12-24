import { Icon } from '../../components/Icon';
import { Popover } from '../../components/ui';
import type { Run } from '../../data/types';

/**
 * A badge for the tests that already failed before the run; its popover lists them per repo, with
 * the secret that would enable each one. Nothing when none did.
 */
export function BaselineBadge({ run }: { run: Run }) {
  const repos = run.repos.filter((r) => (r.baselineFailures ?? []).length > 0);
  if (repos.length === 0) return null;
  const several = run.repos.length > 1;
  const total = repos.reduce((n, r) => n + (r.baselineFailures ?? []).length, 0);
  return (
    <Popover
      title="Already failing tests"
      trigger={
        <button type="button" className="pop-trigger pop-trigger-warn">
          <Icon name="alert" size={13} strokeWidth={2.4} />
          Already failing tests · {total}
          <Icon name="chevronDown" size={12} strokeWidth={2.4} className="pop-trigger-caret" />
        </button>
      }
    >
      <div className="stack baseline-pop" style={{ gap: 10, fontSize: 13 }}>
        <p className="fg2" style={{ margin: 0 }}>
          These failed before the run started, so they don't count against it.
        </p>
        {repos.map((r) => (
          <div key={r.name} className="stack" style={{ gap: 4 }}>
            {several && <strong>{r.name}</strong>}
            <ul className="mini-list" aria-label={`Already failing tests in ${r.name}`}>
              {(r.baselineFailures ?? []).map((b) => (
                <li key={b.name} style={{ display: 'block', fontWeight: 400 }}>
                  <span className="mono" style={{ fontSize: 12 }}>
                    {b.name}
                  </span>
                  {b.secrets.length > 0 && (
                    <span className="fg3"> · needs {b.secrets.join(', ')}</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </Popover>
  );
}

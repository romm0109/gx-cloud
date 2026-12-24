// Reviewer panel: one reviewer of a run, its result and a link to edit the repo's reviewers.
import { Link } from 'react-router';
import type { ReviewerResult } from '@graph-execution-cloud/contracts';
import { Pill } from '../../components/ui';
import type { Tone } from '../../data/status';

export const isBuiltinReviewer = (id: string) =>
  id === 'code' || id === 'tester';

const RUNNING = ['running', 'validating', 'fixing'];
const SEVERITY: Record<'blocker' | 'major' | 'minor', Tone> = {
  blocker: 'err',
  major: 'warn',
  minor: 'neu',
};

export function ReviewerPanel({
  reviewer,
  builtin,
  result,
  nodeStatus,
  repo,
  multiRepo,
  repoSettingsPath,
}: {
  reviewer: {
    id: string;
    nodeId: string;
    name: string;
    block: 'advice' | 'block';
  };
  builtin: boolean;
  result: ReviewerResult | null;
  nodeStatus?: string;
  repo: string;
  multiRepo: boolean;
  repoSettingsPath: string;
}) {
  const title = multiRepo
    ? `${reviewer.name} · ${repo.split('/').pop()}`
    : reviewer.name;

  let body;
  if (!result) {
    body = (
      <p className="fg3" style={{ margin: 0, fontSize: 13 }}>
        {nodeStatus && RUNNING.includes(nodeStatus) ? 'Reviewing…' : 'Waiting'}
      </p>
    );
  } else if (result.status === 'not_needed') {
    body = (
      <p style={{ margin: 0, fontSize: 13 }}>Not needed: no matching files</p>
    );
  } else if (result.status === 'not_performed') {
    body = <p style={{ margin: 0, fontSize: 13 }}>Not performed</p>;
  } else if (result.findings.length === 0) {
    body = <p style={{ margin: 0, fontSize: 13 }}>No open findings</p>;
  } else {
    body = (
      <>
        {result.summary && (
          <p style={{ margin: '0 0 8px', fontSize: 13 }}>{result.summary}</p>
        )}
        <ul
          style={{
            margin: 0,
            padding: 0,
            listStyle: 'none',
            display: 'grid',
            gap: 8,
            fontSize: 13,
          }}
        >
          {result.findings.map((f) => (
            <li key={f.id}>
              <Pill tone={SEVERITY[f.severity]} small>
                {f.severity}
              </Pill>{' '}
              {f.file && (
                <span className="mono" style={{ fontSize: 12 }}>
                  {f.line != null ? `${f.file}:${f.line}` : f.file}
                </span>
              )}{' '}
              {f.description}
            </li>
          ))}
        </ul>
      </>
    );
  }

  return (
    <div>
      <div
        className="stack"
        style={{ padding: 16, borderBottom: '1px solid var(--border)' }}
      >
        <h2 style={{ fontSize: 16, fontWeight: 600, lineHeight: 1.35 }}>
          {title}
        </h2>
        {!builtin && (
          <div>
            <Pill tone="neu" small>
              {reviewer.block === 'block' ? 'Can block' : 'Advice only'}
            </Pill>
          </div>
        )}
      </div>
      <div className="card-b">
        {body}
        <p style={{ margin: '12px 0 0', fontSize: 13 }}>
          <Link to={`${repoSettingsPath}#reviewers`}>
            Edit reviewers for {repo}
          </Link>
          <span className="fg3"> Changes apply to the next run.</span>
        </p>
      </div>
    </div>
  );
}

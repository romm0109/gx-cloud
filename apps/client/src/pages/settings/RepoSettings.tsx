import {
  repoUrl,
  gitHostName,
  gitHostText,
  MAX_ALLOWED_HOSTS,
  normalizeAllowedHost,
  validateAllowedHost,
  validateSecretName,
  type RepoDto,
} from '@graph-execution-cloud/contracts';
import { useId, useState } from 'react';
import { Link, useParams } from 'react-router';
import {
  useClearSetup,
  useDeleteSecret,
  usePutSecret,
  useRepo,
  useUpdateRepo,
} from '../../api/repos';
import { Icon } from '../../components/Icon';
import { EmptyState, InlineError, Skeleton } from '../../components/ui';
import { ReviewersCard } from './ReviewersCard';
import './Settings.css';

const crumbs: React.CSSProperties = { color: 'var(--fg3)' };

/** "19 Nov" */
function formatDayMonth(iso: string): string {
  return new Date(iso).toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
  });
}

export function RepoSettingsPage() {
  // The rest of the path: a GitLab project can be in nested groups.
  const { '*': name = '' } = useParams();
  const query = useRepo(name);

  return (
    <div
      className="page"
      style={{ maxWidth: 920, padding: '32px 24px 64px', gap: 20 }}
    >
      <nav aria-label="Breadcrumb" style={{ fontSize: 13 }}>
        <ol
          className="row wrap"
          style={{
            listStyle: 'none',
            margin: 0,
            padding: 0,
            gap: 6,
            color: 'var(--fg3)',
          }}
        >
          <li>
            <Link to="/settings" style={crumbs}>
              Settings
            </Link>
          </li>
          <li aria-hidden="true">/</li>
          <li>
            <Link to="/settings#github" style={crumbs}>
              {gitHostName()}
            </Link>
          </li>
          <li aria-hidden="true">/</li>
          <li aria-current="page" className="mono">
            {query.data?.fullName ?? name}
          </li>
        </ol>
      </nav>
      {query.data ? (
        <RepoDetail key={query.data.id} repo={query.data} />
      ) : query.isLoading ? (
        <Skeleton lines={4} label="Loading repo settings" />
      ) : query.error?.status === 404 ? (
        <>
          <h1 className="mono page-title" style={{ fontSize: 22 }}>
            {name}
          </h1>
          <EmptyState
            icon="github"
            title="This repo isn't connected"
            action={
              <Link className="btn" to="/settings#github">
                Back to {gitHostName()} settings
              </Link>
            }
          >
            Choose it in Settings › {gitHostName()}.
          </EmptyState>
        </>
      ) : (
        query.error && <InlineError>{query.error.message}</InlineError>
      )}
    </div>
  );
}

function RepoDetail({ repo }: { repo: RepoDto }) {
  return (
    <>
      <div className="row wrap" style={{ gap: 12 }}>
        <h1 className="mono grow" style={{ fontSize: 22, fontWeight: 600 }}>
          {repo.fullName}
        </h1>
        <a
          href={repoUrl(repo.fullName)}
          target="_blank"
          rel="noreferrer"
          style={{ fontSize: 13 }}
        >
          Open on {gitHostName()}
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      </div>
      {repo.status === 'no_access' && (
        <InlineError>
          Your {gitHostName()} account can't reach{' '}
          <span className="mono">{repo.fullName}</span> anymore. Runs can't use
          it until you have access again.
        </InlineError>
      )}
      {repo.status === 'not_found' && (
        <InlineError>
          {gitHostName()} can't find{' '}
          <span className="mono">{repo.fullName}</span> anymore. It may have
          been deleted or renamed.
        </InlineError>
      )}
      <BaseBranch repo={repo} />
      <Secrets repo={repo} />
      <Hosts repo={repo} />
      <Recipe repo={repo} />
      <ReviewersCard repo={repo} />
    </>
  );
}

function BaseBranch({ repo }: { repo: RepoDto }) {
  const [base, setBase] = useState(repo.defaultBaseBranch ?? '');
  const [notice, setNotice] = useState('');
  const update = useUpdateRepo(repo.id);
  const errId = useId();
  const saved = repo.defaultBaseBranch ?? '';

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const branch = base.trim();
    setNotice('');
    update.mutate(
      { defaultBaseBranch: branch || null },
      {
        onSuccess: (r) =>
          setNotice(
            r.defaultBaseBranch
              ? `Saved. Runs start from ${r.defaultBaseBranch}.`
              : gitHostText("Saved. Runs start from GitHub's default branch."),
          ),
      },
    );
  };

  return (
    <section
      aria-labelledby="h-base"
      className="s-card s-card-pad"
      style={{ gap: 8 }}
    >
      <h2 id="h-base" style={{ fontSize: 15, fontWeight: 600 }}>
        Default base branch
      </h2>
      <p className="fg2" style={{ fontSize: 13 }}>
        Runs branch off this and open PRs against it, unless the run says
        otherwise. Leave it empty to use {gitHostName()}'s default branch.
      </p>
      <form
        onSubmit={save}
        noValidate
        className="row wrap"
        style={{ gap: 8, alignItems: 'flex-start' }}
      >
        <div
          style={{
            flex: '0 1 280px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          <label htmlFor="base-branch" className="sr-only">
            Default base branch
          </label>
          <input
            id="base-branch"
            className={`input mono${update.error ? ' input-invalid' : ''}`}
            style={{ height: 36, fontSize: 13 }}
            placeholder="default branch"
            autoComplete="off"
            spellCheck={false}
            value={base}
            onChange={(e) => {
              setBase(e.target.value);
              if (update.error) update.reset();
              setNotice('');
            }}
            aria-invalid={update.error ? true : undefined}
            aria-describedby={update.error ? errId : undefined}
          />
          {update.error && (
            <span id={errId} role="alert" className="field-error">
              {update.error.message}
            </span>
          )}
        </div>
        <button
          type="submit"
          className="btn"
          disabled={update.isPending || base.trim() === saved}
          aria-busy={update.isPending || undefined}
        >
          Save
        </button>
      </form>
      <p aria-live="polite" className="fg3" style={{ fontSize: 12.5 }}>
        {notice}
      </p>
    </section>
  );
}

function Secrets({ repo }: { repo: RepoDto }) {
  const names = repo.secrets.map((s) => s.name);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [replacing, setReplacing] = useState<string | null>(null);
  const [replaceValue, setReplaceValue] = useState('');
  const [rowError, setRowError] = useState('');
  const [notice, setNotice] = useState('');
  const putSecret = usePutSecret(repo.id);
  const deleteSecret = useDeleteSecret(repo.id);
  const errId = useId();

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    const n = name.trim();
    const nameError = validateSecretName(n);
    if (nameError) return setError(nameError);
    if (names.includes(n))
      return setError(`${n} is already set. Use Replace to change its value.`);
    if (!value) return setError('Enter a value.');
    const v = value;
    setValue('');
    setError('');
    putSecret.mutate(
      { name: n, value: v },
      {
        onSuccess: () => {
          setName('');
          setNotice(`${n} added.`);
        },
        onError: (err) => setError(err.message),
      },
    );
  };

  const replace = (n: string) => (e: React.FormEvent) => {
    e.preventDefault();
    if (!replaceValue) return;
    const v = replaceValue;
    setReplaceValue('');
    setRowError('');
    putSecret.mutate(
      { name: n, value: v },
      {
        onSuccess: () => {
          setReplacing(null);
          setNotice(`${n} replaced.`);
        },
        onError: (err) => setRowError(err.message),
      },
    );
  };

  return (
    <section aria-labelledby="h-env" className="s-card">
      <div
        style={{
          padding: '16px 20px',
          borderBottom: '1px solid var(--border)',
        }}
      >
        <h2 id="h-env" style={{ fontSize: 15, fontWeight: 600 }}>
          Secrets for tests
        </h2>
        <p className="s-sub">
          Set as environment variables when tests run. Coding agents can read
          them during a run too, so use test or development values, not
          production credentials. Values are write-only: we never show them
          again, and transcripts mask them as ••••.
        </p>
      </div>
      <ul className="list" style={{ borderBottom: '1px solid var(--border)' }}>
        {names.length === 0 && (
          <li className="fg3" style={{ padding: '12px 20px', fontSize: 13 }}>
            No secrets yet.
          </li>
        )}
        {names.map((v) => (
          <li
            key={v}
            className="row wrap"
            style={{ gap: 12, padding: '12px 20px' }}
          >
            <span className="mono" style={{ flex: '1 1 200px', fontSize: 13 }}>
              {v}
            </span>
            {replacing === v ? (
              <form
                className="row wrap"
                style={{ gap: 8, flex: '2 1 300px' }}
                onSubmit={replace(v)}
              >
                <label htmlFor={`rep-${v}`} className="sr-only">
                  New value for {v}
                </label>
                <input
                  id={`rep-${v}`}
                  type="password"
                  autoComplete="off"
                  autoFocus
                  className="input mono grow"
                  style={{ height: 30, fontSize: 13 }}
                  value={replaceValue}
                  onChange={(e) => {
                    setReplaceValue(e.target.value);
                    setRowError('');
                  }}
                  onKeyDown={(e) => e.key === 'Escape' && setReplacing(null)}
                />
                <button
                  type="submit"
                  className="btn btn-sm btn-primary"
                  style={{ height: 30 }}
                  disabled={!replaceValue || putSecret.isPending}
                >
                  Save
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ height: 30 }}
                  onClick={() => setReplacing(null)}
                >
                  Cancel
                </button>
                {rowError && (
                  <span
                    role="alert"
                    className="field-error"
                    style={{ flexBasis: '100%' }}
                  >
                    {rowError}
                  </span>
                )}
              </form>
            ) : (
              <>
                <span className="row fg3" style={{ gap: 6, fontSize: 12.5 }}>
                  <Icon name="lock" size={13} strokeWidth={2.2} />
                  Set · hidden
                </span>
                <button
                  type="button"
                  className="btn btn-sm"
                  style={{ height: 30, fontSize: 13 }}
                  aria-label={`Replace ${v}`}
                  onClick={() => {
                    setReplacing(v);
                    setReplaceValue('');
                    setRowError('');
                  }}
                >
                  Replace
                </button>
                <button
                  type="button"
                  className="btn btn-sm btn-del"
                  style={{ height: 30, fontSize: 13 }}
                  aria-label={`Remove ${v}`}
                  disabled={deleteSecret.isPending}
                  onClick={() =>
                    deleteSecret.mutate(v, {
                      onSuccess: () => setNotice(`${v} removed.`),
                      onError: (err) => setNotice(err.message),
                    })
                  }
                >
                  Remove
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
      {deleteSecret.error && (
        <div style={{ padding: '12px 20px 0' }}>
          <InlineError>{deleteSecret.error.message}</InlineError>
        </div>
      )}
      <form
        onSubmit={add}
        noValidate
        style={{
          padding: '14px 20px',
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
        }}
      >
        <div className="row wrap" style={{ gap: 10, alignItems: 'flex-end' }}>
          <div
            style={{
              flex: '1 1 200px',
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
          >
            <label htmlFor="ev-name" className="fg2" style={{ fontSize: 12.5 }}>
              Name
            </label>
            <input
              id="ev-name"
              className="input mono"
              style={{ height: 36, fontSize: 13 }}
              placeholder="SENTRY_DSN"
              autoComplete="off"
              spellCheck={false}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError('');
              }}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? errId : undefined}
            />
          </div>
          <div
            style={{
              flex: '2 1 260px',
              display: 'flex',
              flexDirection: 'column',
              gap: 4,
            }}
          >
            <label
              htmlFor="ev-value"
              className="fg2"
              style={{ fontSize: 12.5 }}
            >
              Value
            </label>
            <input
              id="ev-value"
              type="password"
              autoComplete="off"
              className="input mono"
              style={{ height: 36, fontSize: 13 }}
              value={value}
              onChange={(e) => {
                setValue(e.target.value);
                if (error) setError('');
              }}
            />
          </div>
          <button
            type="submit"
            className="btn btn-primary"
            disabled={putSecret.isPending}
          >
            Add
          </button>
        </div>
        {error && (
          <span id={errId} role="alert" className="field-error">
            {error}
          </span>
        )}
      </form>
      <p aria-live="polite" className="sr-only">
        {notice}
      </p>
    </section>
  );
}

function Hosts({ repo }: { repo: RepoDto }) {
  const hosts = repo.allowedHosts;
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const update = useUpdateRepo(repo.id);
  const full = hosts.length >= MAX_ALLOWED_HOSTS;

  const save = (next: string[], onSuccess?: () => void) => {
    setError('');
    update.mutate(
      { allowedHosts: next },
      { onSuccess, onError: (err) => setError(err.message) },
    );
  };

  const add = (e: React.FormEvent) => {
    e.preventDefault();
    const err = validateAllowedHost(input, hosts);
    if (err) return setError(err);
    save([...hosts, normalizeAllowedHost(input)], () => setInput(''));
  };

  return (
    <section aria-labelledby="h-host" className="s-card s-card-pad">
      <div className="row" style={{ alignItems: 'baseline', gap: 12 }}>
        <h2
          id="h-host"
          className="grow"
          style={{ fontSize: 15, fontWeight: 600 }}
        >
          Extra allowed hosts
        </h2>
        <span className="fg3" style={{ fontSize: 12.5 }} aria-live="polite">
          {hosts.length} of {MAX_ALLOWED_HOSTS}
        </span>
      </div>
      <p className="fg2" style={{ fontSize: 13 }}>
        The sandbox reaches {gitHostName()} and public package registries. Add
        exact hostnames for anything else, such as a private registry. No
        wildcards.
      </p>
      {hosts.length > 0 && (
        <ul
          className="row wrap"
          style={{ listStyle: 'none', margin: 0, padding: 0, gap: 8 }}
        >
          {hosts.map((h) => (
            <li key={h} className="host-chip mono">
              {h}
              <button
                type="button"
                aria-label={`Remove ${h}`}
                disabled={update.isPending}
                onClick={() => save(hosts.filter((x) => x !== h))}
              >
                <Icon name="x" size={13} strokeWidth={2.2} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <form
        onSubmit={add}
        noValidate
        className="row wrap"
        style={{ gap: 8, alignItems: 'flex-start' }}
      >
        <div
          style={{
            flex: '1 1 280px',
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
          }}
        >
          <label htmlFor="host-input" className="sr-only">
            Hostname
          </label>
          <input
            id="host-input"
            className={`input mono${error ? ' input-invalid' : ''}`}
            style={{ height: 36, fontSize: 13 }}
            placeholder="npm.acme.dev"
            autoComplete="off"
            spellCheck={false}
            value={input}
            disabled={full}
            onChange={(e) => {
              setInput(e.target.value);
              if (error) setError('');
            }}
            aria-invalid={error ? true : undefined}
            aria-describedby={
              error ? 'host-err' : full ? 'host-full' : undefined
            }
          />
          {error && (
            <span id="host-err" role="alert" className="field-error">
              {error}
            </span>
          )}
          {full && !error && (
            <span id="host-full" className="hint">
              That's the limit of {MAX_ALLOWED_HOSTS}. Remove one to add
              another.
            </span>
          )}
        </div>
        <button
          type="submit"
          className="btn"
          disabled={full || update.isPending}
        >
          Add host
        </button>
      </form>
    </section>
  );
}

function Recipe({ repo }: { repo: RepoDto }) {
  const [confirming, setConfirming] = useState(false);
  const clear = useClearSetup(repo.id);
  const spec = repo.setup?.spec;
  const cmds = spec
    ? [
        ...(spec.install ?? []),
        ...(spec.build ?? []),
        ...(spec.lint ?? []),
        ...(spec.test ?? []),
      ]
    : [];

  return (
    <section aria-labelledby="h-rec" className="s-card s-card-pad">
      <div className="row wrap" style={{ gap: 12 }}>
        <h2
          id="h-rec"
          className="grow"
          style={{ fontSize: 15, fontWeight: 600 }}
        >
          Saved setup
        </h2>
        {repo.setup &&
          (confirming ? (
            <span className="row wrap" style={{ gap: 8 }}>
              <span className="fg2" style={{ fontSize: 13 }}>
                The next run works it out again.
              </span>
              <button
                type="button"
                className="btn btn-err-solid"
                style={{ height: 32 }}
                disabled={clear.isPending}
                onClick={() =>
                  clear.mutate(undefined, {
                    onSuccess: () => setConfirming(false),
                  })
                }
              >
                Clear setup
              </button>
              <button
                type="button"
                className="btn"
                style={{ height: 32 }}
                onClick={() => setConfirming(false)}
              >
                Cancel
              </button>
            </span>
          ) : (
            <button
              type="button"
              className="btn btn-del"
              style={{ height: 32 }}
              onClick={() => setConfirming(true)}
            >
              Clear
            </button>
          ))}
      </div>
      <p className="fg2" style={{ fontSize: 13 }}>
        Worked out on the first run and reused when a sandbox starts. A setup
        file committed in the repo takes its place. Clear it to work it out
        again on the next run.
      </p>
      {clear.error && <InlineError>{clear.error.message}</InlineError>}
      {repo.setup ? (
        <>
          {cmds.length > 0 ? (
            <pre
              className="code"
              aria-label="Saved setup commands"
              style={{ lineHeight: 1.7, padding: 12 }}
            >
              {cmds.map((c, i) => (
                <span key={i} style={{ display: 'block' }}>
                  <span className="fg3" aria-hidden="true">
                    ${' '}
                  </span>
                  {c}
                </span>
              ))}
            </pre>
          ) : (
            <p className="fg3" style={{ fontSize: 13 }}>
              The saved setup has no commands.
            </p>
          )}
          <p className="fg3" style={{ fontSize: 12.5 }}>
            Last worked {formatDayMonth(repo.setup.lastSucceededAt)}
          </p>
        </>
      ) : (
        <p
          role="status"
          className="fg3"
          style={{
            fontSize: 13,
            padding: '12px',
            borderRadius: 8,
            border: '1px dashed var(--border2)',
          }}
        >
          No saved setup yet. The next run on this repo works one out.
        </p>
      )}
    </section>
  );
}

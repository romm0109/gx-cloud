import {
  gitHostName,
  MAX_CUSTOM_REVIEWERS,
  defaultRepoFile,
  repoFileError,
  reviewerFilesError,
  reviewerIdFromName,
  reviewerInstructionsError,
  reviewerNameError,
  type RepoDto,
  type ReviewerBlock,
  type ReviewerDto,
} from '@graph-execution-cloud/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import {
  useCreateReviewer,
  useDeleteReviewer,
  useReviewerRepoFile,
  useReviewers,
  useUpdateReviewer,
} from '../../api/repos';
import { ConfirmFrame } from '../../components/ConfirmFrame';
import { Icon } from '../../components/Icon';
import { InlineError, Pill, Skeleton } from '../../components/ui';

const NEW = '__new__';

export function ReviewersCard({ repo }: { repo: RepoDto }) {
  const query = useReviewers(repo.id);
  const update = useUpdateReviewer(repo.id);
  const [open, setOpen] = useState<string | null>(null);
  const ref = useRef<HTMLElement>(null);
  const { hash } = useLocation();
  const items = query.data?.items;
  const loaded = !!items;

  useEffect(() => {
    if (hash === '#reviewers') ref.current?.scrollIntoView?.();
  }, [hash, loaded]);

  const custom = (items ?? []).filter((r) => !r.builtin);
  const full = custom.length >= MAX_CUSTOM_REVIEWERS;

  return (
    <section
      ref={ref}
      id="reviewers"
      aria-labelledby="h-reviewers"
      className="s-card s-card-pad"
    >
      <div className="row wrap" style={{ gap: 12 }}>
        <h2
          id="h-reviewers"
          className="grow"
          style={{ fontSize: 15, fontWeight: 600 }}
        >
          Reviewers
        </h2>
        <button
          type="button"
          className="btn"
          disabled={!items || full}
          onClick={() => setOpen(NEW)}
        >
          Add reviewer
        </button>
      </div>
      {full && (
        <p className="fg3" style={{ fontSize: 12.5 }}>
          {`Up to ${MAX_CUSTOM_REVIEWERS} custom reviewers`}
        </p>
      )}
      {query.isLoading && <Skeleton lines={3} label="Loading reviewers" />}
      {query.error && <InlineError>{query.error.message}</InlineError>}
      {items && (
        <ul className="list" style={{ listStyle: 'none', padding: 0 }}>
          {items.map((r) => (
            <li
              key={r.id}
              style={{ borderTop: '1px solid var(--border)', padding: '8px 0' }}
            >
              <div className="row wrap" style={{ gap: 10 }}>
                <button
                  type="button"
                  className="row grow"
                  style={{
                    gap: 8,
                    background: 'none',
                    border: 0,
                    padding: 0,
                    textAlign: 'left',
                    color: 'inherit',
                    cursor: 'pointer',
                    font: 'inherit',
                  }}
                  aria-expanded={open === r.id}
                  onClick={() => setOpen(open === r.id ? null : r.id)}
                >
                  <span style={{ fontWeight: 500 }}>{r.name}</span>
                  {r.builtin && (
                    <span title="Built-in reviewers are always on">
                      <Icon name="lock" size={13} strokeWidth={2.2} />
                      <span className="sr-only">
                        Built-in reviewers are always on
                      </span>
                    </span>
                  )}
                  {r.builtin && r.customized && (
                    <Pill tone="accent" small>
                      Customized
                    </Pill>
                  )}
                  {!r.builtin && (
                    <span className="fg3" style={{ fontSize: 12.5 }}>
                      {r.block === 'block' ? 'Can block' : 'Advice only'}
                    </span>
                  )}
                </button>
                {!r.builtin && (
                  <label className="s-inline-check">
                    <input
                      type="checkbox"
                      className="s-switch"
                      aria-label={`${r.name} enabled`}
                      checked={r.enabled}
                      disabled={update.isPending}
                      onChange={(e) =>
                        update.mutate({
                          id: r.id,
                          body: { enabled: e.target.checked },
                        })
                      }
                    />
                  </label>
                )}
              </div>
              {open === r.id && (
                <ReviewerEditor
                  repoId={repo.id}
                  reviewer={r}
                  all={items}
                  onClose={() => setOpen(null)}
                />
              )}
            </li>
          ))}
        </ul>
      )}
      {open === NEW && items && (
        <ReviewerEditor
          repoId={repo.id}
          reviewer={null}
          all={items}
          onClose={() => setOpen(null)}
        />
      )}
      {update.error && <InlineError>{update.error.message}</InlineError>}
      <p className="fg3" style={{ fontSize: 12.5 }}>
        Each reviewer adds time to every run.
      </p>
    </section>
  );
}

function ReviewerEditor({
  repoId,
  reviewer,
  all,
  onClose,
}: {
  repoId: string;
  reviewer: ReviewerDto | null;
  all: ReviewerDto[];
  onClose: () => void;
}) {
  const builtin = reviewer?.builtin ?? false;
  const uid = useId();
  const [name, setName] = useState(reviewer?.name ?? '');
  const [instructions, setInstructions] = useState(
    builtin && !reviewer?.customized
      ? (reviewer?.defaultInstructions ?? '')
      : (reviewer?.instructions ?? ''),
  );
  const [block, setBlock] = useState<ReviewerBlock>(
    reviewer?.block ?? 'advice',
  );
  const [enabled, setEnabled] = useState(reviewer?.enabled ?? true);
  const [repoFile, setRepoFile] = useState(
    reviewer && !builtin ? reviewer.repoFile : '',
  );
  const [filesText, setFilesText] = useState(
    (reviewer?.files ?? []).join('\n'),
  );
  const [error, setError] = useState('');
  const [confirming, setConfirming] = useState<'reset' | 'delete' | null>(null);
  const create = useCreateReviewer(repoId);
  const update = useUpdateReviewer(repoId);
  const del = useDeleteReviewer(repoId);
  const busy = create.isPending || update.isPending || del.isPending;

  const others = all.filter((r) => r.id !== reviewer?.id);
  const defaultFile = reviewer
    ? reviewer.repoFile
    : defaultRepoFile(
        reviewerIdFromName(
          name,
          all.map((r) => r.id),
        ),
      );
  const shownFile = builtin ? defaultFile : repoFile.trim() || defaultFile;

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const instrErr = reviewerInstructionsError(instructions, { builtin });
    if (instrErr) return setError(instrErr);
    const fail = { onError: (err: Error) => setError(err.message) };
    if (builtin) {
      return update.mutate(
        { id: reviewer!.id, body: { instructions } },
        { ...fail, onSuccess: onClose },
      );
    }
    const nameErr = reviewerNameError(name);
    if (nameErr) return setError(nameErr);
    const files = filesText
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    const filesErr = reviewerFilesError(files);
    if (filesErr) return setError(filesErr);
    const typedFile = repoFile.trim();
    if (typedFile) {
      const fileErr = repoFileError(typedFile, {
        builtin: false,
        others: others.map((r) => r.repoFile),
      });
      if (fileErr) return setError(fileErr);
    }
    const body = {
      name: name.trim(),
      instructions,
      enabled,
      block,
      files,
      ...(typedFile ? { repoFile: typedFile } : {}),
    };
    if (reviewer) {
      update.mutate({ id: reviewer.id, body }, { ...fail, onSuccess: onClose });
    } else {
      create.mutate(body, { ...fail, onSuccess: onClose });
    }
  };

  const confirmAction = () =>
    del.mutate(reviewer!.id, {
      onSuccess: onClose,
      onError: (err) => {
        setConfirming(null);
        setError(err.message);
      },
    });

  return (
    <form
      onSubmit={save}
      noValidate
      aria-label={reviewer ? `Edit ${reviewer.name}` : 'New reviewer'}
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: '12px 0 4px',
      }}
    >
      {!builtin && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          <label
            htmlFor={`${uid}-name`}
            className="fg2"
            style={{ fontSize: 12.5 }}
          >
            Name
          </label>
          <input
            id={`${uid}-name`}
            className="input"
            style={{ height: 36, fontSize: 13 }}
            value={name}
            autoComplete="off"
            onChange={(e) => setName(e.target.value)}
          />
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <label
          htmlFor={`${uid}-ins`}
          className="fg2"
          style={{ fontSize: 12.5 }}
        >
          Instructions
        </label>
        <textarea
          id={`${uid}-ins`}
          className="textarea mono"
          rows={8}
          style={{ fontSize: 13 }}
          value={instructions}
          onChange={(e) => setInstructions(e.target.value)}
        />
      </div>
      {!builtin && (
        <>
          <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
            <legend className="fg2" style={{ fontSize: 12.5 }}>
              Findings
            </legend>
            {(
              [
                ['advice', 'Advice only: listed in the PR, never fixed'],
                ['block', 'Can block: blockers and majors are fixed'],
              ] as const
            ).map(([v, label]) => (
              <label
                key={v}
                className="row"
                style={{ gap: 8, fontSize: 13, padding: '2px 0' }}
              >
                <input
                  type="radio"
                  name={`${uid}-block`}
                  checked={block === v}
                  onChange={() => setBlock(v)}
                />
                {label}
              </label>
            ))}
          </fieldset>
          <label className="row" style={{ gap: 8, fontSize: 13 }}>
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            Enabled
          </label>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <label
              htmlFor={`${uid}-file`}
              className="fg2"
              style={{ fontSize: 12.5 }}
            >
              Repo file name
            </label>
            <input
              id={`${uid}-file`}
              className="input mono"
              style={{ height: 36, fontSize: 13 }}
              placeholder={defaultFile}
              autoComplete="off"
              spellCheck={false}
              value={repoFile}
              onChange={(e) => setRepoFile(e.target.value)}
            />
          </div>
          <details>
            <summary style={{ cursor: 'pointer', fontSize: 13 }}>
              Advanced
            </summary>
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                paddingTop: 8,
              }}
            >
              <label
                htmlFor={`${uid}-files`}
                className="fg2"
                style={{ fontSize: 12.5 }}
              >
                File filters
              </label>
              <textarea
                id={`${uid}-files`}
                className="textarea mono"
                rows={3}
                style={{ fontSize: 13 }}
                spellCheck={false}
                aria-describedby={`${uid}-files-help`}
                value={filesText}
                onChange={(e) => setFilesText(e.target.value)}
              />
              <span id={`${uid}-files-help`} className="hint">
                Only these files' changes are reviewed. Start a line with ! to
                exclude.
              </span>
            </div>
          </details>
        </>
      )}
      {error && (
        <span role="alert" className="field-error">
          {error}
        </span>
      )}
      {confirming ? (
        <ConfirmFrame>
          <div className="row wrap" style={{ gap: 8 }}>
            <span className="fg2" style={{ fontSize: 13 }}>
              {confirming === 'reset'
                ? `Reset ${reviewer!.name} to the default instructions?`
                : `Delete the ${reviewer!.name} reviewer?`}
            </span>
            <button
              type="button"
              className="btn btn-err-solid"
              disabled={busy}
              onClick={confirmAction}
            >
              {confirming === 'reset' ? 'Reset' : 'Delete'}
            </button>
            <button
              type="button"
              className="btn"
              onClick={() => setConfirming(null)}
            >
              Cancel
            </button>
          </div>
        </ConfirmFrame>
      ) : (
        <div className="row wrap" style={{ gap: 8 }}>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Save
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Cancel
          </button>
          {builtin && reviewer?.customized && (
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => setConfirming('reset')}
            >
              Reset to default
            </button>
          )}
          {reviewer && !builtin && (
            <button
              type="button"
              className="btn btn-del"
              disabled={busy}
              onClick={() => setConfirming('delete')}
            >
              Delete
            </button>
          )}
        </div>
      )}
      <p className="fg2" style={{ fontSize: 13 }}>
        Also reads <span className="mono">{shownFile}</span> from your repo
      </p>
      {reviewer && (
        <RepoFilePreview
          repoId={repoId}
          reviewerId={reviewer.id}
          repoFile={reviewer.repoFile}
        />
      )}
    </form>
  );
}

function RepoFilePreview({
  repoId,
  reviewerId,
  repoFile,
}: {
  repoId: string;
  reviewerId: string;
  repoFile: string;
}) {
  const q = useReviewerRepoFile(repoId, reviewerId, repoFile);
  if (q.isLoading) return <Skeleton lines={3} label={`Loading ${repoFile}`} />;
  const d = q.data;
  if (q.error || !d || d.status === 'error') {
    return (
      <p className="fg3" role="status" style={{ fontSize: 13 }}>
        Couldn't load <span className="mono">{repoFile}</span> from{' '}
        {gitHostName()}.
      </p>
    );
  }
  if (d.status === 'missing') {
    return (
      <p className="fg3" style={{ fontSize: 13 }}>
        No <span className="mono">{repoFile}</span> in your repo yet.{' '}
        <a href={d.editUrl} target="_blank" rel="noreferrer">
          Create it on {gitHostName()}
          <span className="sr-only"> (opens in a new tab)</span>
        </a>
      </p>
    );
  }
  return (
    <>
      <pre
        className="code"
        aria-label={`${repoFile} content`}
        style={{ padding: 12, whiteSpace: 'pre-wrap', margin: 0 }}
      >
        {d.content}
      </pre>
      <a
        href={d.editUrl}
        target="_blank"
        rel="noreferrer"
        style={{ fontSize: 13 }}
      >
        Edit on {gitHostName()}
        <span className="sr-only"> (opens in a new tab)</span>
      </a>
    </>
  );
}

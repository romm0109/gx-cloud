import { gitHostText } from '@graph-execution-cloud/contracts';
import type { GitHubRepoChoiceDto } from '@graph-execution-cloud/contracts';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useScrollLock } from '../../layout/scrollLock';
import {
  useGitHubRepos,
  useRepos,
  useSelectRepo,
  useUnselectRepo,
} from '../../api/repos';
import { InlineError, Skeleton } from '../../components/ui';

/**
 * "Choose repos" dialog. Lists the user's GitHub repos live, with a search box and one
 * checkbox per repo. Checking selects it; unchecking asks first, because unselecting
 * deletes the repo's secrets and saved setup.
 * Escape closes, focus moves into the dialog and is trapped there; the caller returns
 * focus to the opener via `onClose`.
 */
export function RepoPicker({ onClose }: { onClose: () => void }) {
  const titleId = useId();
  const searchId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState('');
  const [confirming, setConfirming] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<number | null>(null);

  const gh = useGitHubRepos(true);
  const selected = useRepos();
  const selectRepo = useSelectRepo();
  const unselectRepo = useUnselectRepo();

  useEffect(() => {
    searchRef.current?.focus();
  }, []);

  useScrollLock();
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (e.key !== 'Tab' || !dialogRef.current) return;
      const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])',
      );
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  const items = useMemo(() => {
    const q = query.trim().toLowerCase();
    const all = gh.data?.items ?? [];
    return q ? all.filter((r) => r.fullName.toLowerCase().includes(q)) : all;
  }, [gh.data, query]);

  const repoIdFor = (r: GitHubRepoChoiceDto) =>
    selected.data?.items.find((s) => s.githubRepoId === r.githubRepoId)?.id;

  const select = async (r: GitHubRepoChoiceDto) => {
    setError('');
    setPending(r.githubRepoId);
    try {
      await selectRepo.mutateAsync(r.fullName);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(null);
    }
  };

  const unselect = async (r: GitHubRepoChoiceDto) => {
    const id = repoIdFor(r);
    setConfirming(null);
    if (!id) return;
    setError('');
    setPending(r.githubRepoId);
    try {
      await unselectRepo.mutateAsync(id);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPending(null);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal"
        style={{ maxWidth: 560, padding: 20, gap: 12 }}
      >
        <h2 id={titleId} style={{ fontSize: 16, fontWeight: 600 }}>
          Choose repos
        </h2>
        <p className="fg2" style={{ fontSize: 13 }}>
          Runs may use only the repos you choose here.
        </p>
        <div className="field">
          <label htmlFor={searchId} className="sr-only">
            Search repos
          </label>
          <input
            ref={searchRef}
            id={searchId}
            type="search"
            className="input mono"
            placeholder="Search repos"
            autoComplete="off"
            spellCheck={false}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        {error && <InlineError>{error}</InlineError>}
        {gh.error && <InlineError>{gh.error.message}</InlineError>}
        {gh.isLoading && (
          <Skeleton
            lines={4}
            label={gitHostText('Loading your GitHub repos')}
          />
        )}
        {gh.data && (
          <ul
            className="list"
            style={{
              maxHeight: 360,
              overflowY: 'auto',
              border: '1px solid var(--border)',
              borderRadius: 8,
            }}
          >
            {items.length === 0 && (
              <li
                className="fg3"
                style={{ padding: '12px 14px', fontSize: 13 }}
              >
                {query.trim()
                  ? `No repos match “${query.trim()}”.`
                  : gitHostText('No repos on your GitHub account.')}
              </li>
            )}
            {items.map((r) => {
              const id = `pick-${r.githubRepoId}`;
              const hintId = `${id}-hint`;
              return (
                <li
                  key={r.githubRepoId}
                  style={{
                    padding: '10px 14px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 6,
                  }}
                >
                  <div className="row wrap" style={{ gap: 8 }}>
                    <input
                      id={id}
                      type="checkbox"
                      checked={r.selected}
                      disabled={pending === r.githubRepoId}
                      aria-describedby={r.canPush ? undefined : hintId}
                      onChange={() => {
                        if (r.selected) setConfirming(r.githubRepoId);
                        else void select(r);
                      }}
                    />
                    <label
                      htmlFor={id}
                      className="mono grow"
                      style={{ fontSize: 13 }}
                    >
                      {r.fullName}
                    </label>
                    {r.isPrivate && <span className="chip">private</span>}
                    {!r.canPush && (
                      <span
                        className="chip"
                        title="Runs need your write access"
                      >
                        read-only
                      </span>
                    )}
                  </div>
                  {!r.canPush && (
                    <span
                      id={hintId}
                      className="fg3"
                      style={{ fontSize: 12.5, paddingLeft: 24 }}
                    >
                      Runs need your write access
                    </span>
                  )}
                  {confirming === r.githubRepoId && (
                    <div
                      className="alert alert-warn"
                      role="group"
                      aria-label={`Unselect ${r.fullName}`}
                    >
                      <span className="grow">
                        Unselecting deletes its secrets and saved setup.
                      </span>
                      <button
                        type="button"
                        className="btn btn-sm btn-danger"
                        onClick={() => void unselect(r)}
                      >
                        Unselect
                      </button>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => setConfirming(null)}
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        <div className="row" style={{ justifyContent: 'flex-end' }}>
          <button type="button" className="btn btn-primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </div>
  );
}

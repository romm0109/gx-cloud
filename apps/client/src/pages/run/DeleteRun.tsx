import { gitHostName } from '@graph-execution-cloud/contracts';
import { useState } from 'react';
import { useNavigate } from 'react-router';
import { useDeleteRun } from '../../api/runs';
import { Icon } from '../../components/Icon';
import { ConfirmFrame } from '../../components/ConfirmFrame';
import type { Run } from '../../data/types';

/** The statuses a run can be deleted in: it has ended. */
export const ENDED_STATUSES: readonly Run['status'][] = [
  'done',
  'partial',
  'cancelled',
  'failed',
];

/** Ended statuses that stop the run's steps where it was: the steps after it never happen. */
export const STOPPED_STATUSES: readonly Run['status'][] = [
  'cancelled',
  'failed',
];

/** What a PR row that never opened says once the run ended; undefined while it still can open. */
export function noPrReason(run: Pick<Run, 'status'>): string | undefined {
  if (ENDED_STATUSES.includes(run.status)) return 'No PR: the run ended';
  return undefined;
}

/**
 * The delete-run confirmation, in the page (never `window.confirm`). For a real run (`real`),
 * **Delete run** calls the API and goes to `/runs`; on sample runs it only closes.
 */
export function DeleteRunConfirm({
  run,
  real,
  onClose,
}: {
  run: Run;
  real: boolean;
  onClose: () => void;
}) {
  const del = useDeleteRun(real ? run.id : undefined);
  const nav = useNavigate();
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setError(null);
    if (!real) {
      onClose();
      return;
    }
    try {
      await del.mutateAsync();
      nav('/runs', { replace: true });
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Couldn't delete the run. Try again.",
      );
    }
  };

  return (
    <ConfirmFrame>
      <div
        role="alertdialog"
        aria-labelledby="delete-run-t"
        className="alert alert-warn row wrap"
        style={{ gap: 12 }}
      >
        <Icon name="alert" size={16} />
        <span id="delete-run-t" className="grow">
          Delete this run and its history? Pull requests on {gitHostName()} stay
          as they are.
        </span>
        <button
          type="button"
          className="btn btn-sm btn-danger"
          onClick={() => void confirm()}
          disabled={del.isPending}
        >
          {del.isPending ? 'Deleting…' : 'Delete run'}
        </button>
        <button
          type="button"
          className="btn btn-sm"
          onClick={onClose}
          autoFocus
        >
          Keep it
        </button>
        {error && (
          <p
            role="alert"
            style={{ flexBasis: '100%', margin: 0, color: 'var(--err)' }}
          >
            {error}
          </p>
        )}
      </div>
    </ConfirmFrame>
  );
}

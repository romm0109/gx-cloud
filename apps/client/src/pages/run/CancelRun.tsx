import { useState } from 'react';
import { useCancelRun } from '../../api/runs';
import { Icon } from '../../components/Icon';
import { ConfirmFrame } from '../../components/ConfirmFrame';
import type { Run } from '../../data/types';

/** What cancelling does to this run, in words (PRD 7.12, 7.16). */
export function cancelConfirmText(
  run: Pick<Run, 'tasks' | 'branch'>,
): React.ReactNode {
  const merged = run.tasks.some((t) => t.state === 'merged');
  const started = run.tasks.some((t) => t.state !== 'not_started');
  if (merged) {
    return (
      <>
        Cancel this run? The finished work is published, the unfinished work
        as a draft PR on <span className="mono">{run.branch}</span>. The run
        ends Cancelled, the working hours it used still count, and it can be
        resumed for 7 days.
      </>
    );
  }
  if (!started) {
    return (
      <>
        Cancel this run? Nothing has started, so there's no PR and it won't use
        any of your working hours. The run ends Cancelled.
      </>
    );
  }
  return (
    <>
      Cancel this run? No task has finished, so there's no PR. The run ends
      Cancelled and you get back the working hours it used.
    </>
  );
}

/**
 * The cancel confirmation. For a real run (`real`), the danger button calls the API and shows
 * its error on failure; on sample runs it only closes.
 */
export function CancelRunConfirm({
  run,
  real,
  onClose,
}: {
  run: Run;
  real: boolean;
  onClose: () => void;
}) {
  const cancel = useCancelRun(real ? run.id : undefined);
  const [error, setError] = useState<string | null>(null);

  const confirm = async () => {
    setError(null);
    if (!real) {
      onClose();
      return;
    }
    try {
      await cancel.mutateAsync();
      onClose();
    } catch (e) {
      setError(
        e instanceof Error ? e.message : "Couldn't cancel the run. Try again.",
      );
    }
  };

  return (
    <ConfirmFrame>
    <div
      role="alertdialog"
      aria-labelledby="cancel-t"
      className="alert alert-warn row wrap"
      style={{ gap: 12 }}
    >
      <Icon name="alert" size={16} />
      <span id="cancel-t" className="grow">
        {cancelConfirmText(run)}
      </span>
      <button
        type="button"
        className="btn btn-sm btn-danger"
        onClick={() => void confirm()}
        disabled={cancel.isPending}
      >
        {cancel.isPending ? 'Cancelling…' : 'Cancel run'}
      </button>
      <button type="button" className="btn btn-sm" onClick={onClose} autoFocus>
        Keep running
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

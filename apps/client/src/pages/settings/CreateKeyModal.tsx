import type { ApiKeyExpiry } from '@graph-execution-cloud/contracts';
import { useEffect, useId, useRef, useState } from 'react';
import { useScrollLock } from '../../layout/scrollLock';
import { CopyField } from '../../components/ui';

type ExpiryChoice = 'never' | '30d' | '90d' | 'date';

/** Tomorrow in local time as `YYYY-MM-DD`, the earliest date the picker offers. */
function tomorrow(): string {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * "Create key" dialog. Step 1 asks for a name and an expiry; step 2 shows the key once.
 * `onCreate` creates the key through the API and resolves to the full key.
 * Escape closes, focus moves into the dialog and is trapped there, and goes
 * back to the opener on close (handled by the caller via `onClose`).
 */
export function CreateKeyModal({
  onCreate,
  onClose,
}: {
  onCreate: (name: string, expiresIn: ApiKeyExpiry) => Promise<string>;
  onClose: () => void;
}) {
  const titleId = useId();
  const nameId = useId();
  const errId = useId();
  const expiryId = useId();
  const dateId = useId();
  const dateErrId = useId();
  const apiErrId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef<HTMLButtonElement>(null);
  const [name, setName] = useState('');
  const [error, setError] = useState('');
  const [expiry, setExpiry] = useState<ExpiryChoice>('never');
  const [date, setDate] = useState('');
  const [dateError, setDateError] = useState('');
  const [apiError, setApiError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const dateRef = useRef<HTMLInputElement>(null);
  const [created, setCreated] = useState<{ name: string; key: string } | null>(
    null,
  );

  useEffect(() => {
    (created ? doneRef.current : nameRef.current)?.focus();
  }, [created]);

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

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    const n = name.trim();
    if (!n) {
      setError('Give the key a name, like “Work laptop”.');
      nameRef.current?.focus();
      return;
    }
    if (expiry === 'date' && !date) {
      setDateError('Pick the date the key stops working.');
      dateRef.current?.focus();
      return;
    }
    const expiresIn: ApiKeyExpiry = expiry === 'date' ? { date } : expiry;
    setApiError('');
    setSubmitting(true);
    try {
      const key = await onCreate(n, expiresIn);
      setCreated({ name: n, key });
    } catch (err) {
      setApiError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        // Closing on backdrop click is fine before the key exists; afterwards
        // require the explicit button so the key isn't lost by accident.
        if (e.target === e.currentTarget && !created) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        className="modal"
        style={{ maxWidth: 520, padding: 20, gap: 12 }}
      >
        {!created ? (
          <form
            onSubmit={(e) => void submit(e)}
            style={{ display: 'flex', flexDirection: 'column', gap: 12 }}
            noValidate
          >
            <h2 id={titleId} style={{ fontSize: 16, fontWeight: 600 }}>
              Create key
            </h2>
            <p className="fg2" style={{ fontSize: 13 }}>
              Name it after the machine and agent that will use it.
            </p>
            <div className="field">
              <label htmlFor={nameId}>Name</label>
              <input
                ref={nameRef}
                id={nameId}
                className="input"
                placeholder="Work laptop"
                value={name}
                maxLength={60}
                onChange={(e) => {
                  setName(e.target.value);
                  if (error) setError('');
                }}
                aria-invalid={error ? true : undefined}
                aria-describedby={error ? errId : undefined}
              />
              {error && (
                <span id={errId} role="alert" className="field-error">
                  {error}
                </span>
              )}
            </div>
            <div className="field">
              <label htmlFor={expiryId}>Expires</label>
              <select
                id={expiryId}
                className="select"
                value={expiry}
                onChange={(e) => {
                  setExpiry(e.target.value as ExpiryChoice);
                  setDateError('');
                  setApiError('');
                }}
              >
                <option value="never">Never</option>
                <option value="30d">30 days</option>
                <option value="90d">90 days</option>
                <option value="date">Pick a date</option>
              </select>
            </div>
            {expiry === 'date' && (
              <div className="field">
                <label htmlFor={dateId}>Expiry date</label>
                <input
                  ref={dateRef}
                  id={dateId}
                  type="date"
                  className="input"
                  min={tomorrow()}
                  value={date}
                  onChange={(e) => {
                    setDate(e.target.value);
                    setDateError('');
                    setApiError('');
                  }}
                  aria-invalid={dateError ? true : undefined}
                  aria-describedby={dateError ? dateErrId : undefined}
                />
                <span className="fg3" style={{ fontSize: 12.5 }}>
                  The key stops working at the end of this day (UTC).
                </span>
                {dateError && (
                  <span id={dateErrId} role="alert" className="field-error">
                    {dateError}
                  </span>
                )}
              </div>
            )}
            {apiError && (
              <span id={apiErrId} role="alert" className="field-error">
                {apiError}
              </span>
            )}
            <div className="row" style={{ justifyContent: 'flex-end', gap: 8 }}>
              <button type="button" className="btn" onClick={onClose}>
                Cancel
              </button>
              <button
                type="submit"
                className="btn btn-primary"
                disabled={submitting}
                aria-busy={submitting || undefined}
              >
                {submitting ? 'Creating…' : 'Create key'}
              </button>
            </div>
          </form>
        ) : (
          <>
            <h2 id={titleId} style={{ fontSize: 16, fontWeight: 600 }}>
              Key created: {created.name}
            </h2>
            <p
              style={{
                padding: '10px 12px',
                borderRadius: 8,
                background: 'var(--warn-bg)',
                fontSize: 13,
              }}
            >
              <strong style={{ color: 'var(--warn)' }}>Shown once.</strong> Copy
              it now; we only keep a hash.
            </p>
            <CopyField value={created.key} label="New API key" />
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button
                ref={doneRef}
                type="button"
                className="btn btn-primary"
                onClick={onClose}
              >
                I've copied it
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

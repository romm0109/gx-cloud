import { useState } from 'react';
import type { PrSize, UpdateSettingsBody } from '@graph-execution-cloud/contracts';
import { useSettings, useUpdateSettings } from '../../api/settings';
import { InlineError } from '../../components/ui';

const PR_SIZE_OPTIONS: { id: PrSize; label: string; line: string }[] = [
  {
    id: 'bigger',
    label: 'Bigger PRs',
    line: 'One PR per feature; split only when parts are really separate.',
  },
  {
    id: 'smaller',
    label: 'Smaller PRs',
    line: 'Split into more, smaller PRs that are quicker to review.',
  },
];

export function PrsSection() {
  const settings = useSettings();
  const update = useUpdateSettings();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const s = settings.data;

  const save = (body: UpdateSettingsBody) => {
    setNotice('');
    setError('');
    update.mutate(body, {
      onSuccess: () => setNotice('Saved.'),
      onError: (err) => setError(err.message),
    });
  };

  return (
    <section
      id="prs"
      aria-labelledby="h-prs"
      className="s-card s-card-pad"
      style={{ gap: 14 }}
    >
      <h2 id="h-prs" className="s-h2">
        PRs
      </h2>
      {settings.error && <InlineError>{settings.error.message}</InlineError>}
      <label className="s-inline-check">
        <input
          type="checkbox"
          role="switch"
          className="s-switch"
          checked={s?.slicePrs ?? false}
          aria-checked={s?.slicePrs ?? false}
          disabled={!s}
          onChange={(e) => save({ slicePrs: e.target.checked })}
        />
        Split features into stacked PRs
      </label>
      {s?.slicePrs && (
        <fieldset className="s-options">
          <legend className="s-label">PR size</legend>
          {PR_SIZE_OPTIONS.map((o) => (
            <label
              key={o.id}
              className={`s-option${s.prSize === o.id ? ' is-on' : ''}`}
            >
              <input
                type="radio"
                name="pr-size"
                value={o.id}
                checked={s.prSize === o.id}
                onChange={() => save({ prSize: o.id })}
                aria-describedby={`pr-size-${o.id}-line`}
              />
              <span>
                <span style={{ display: 'block', fontWeight: 600 }}>
                  {o.label}
                </span>
                <span
                  id={`pr-size-${o.id}-line`}
                  className="fg2"
                  style={{ fontSize: 13 }}
                >
                  {o.line}
                </span>
              </span>
            </label>
          ))}
        </fieldset>
      )}
      {error && <InlineError>{error}</InlineError>}
      <p aria-live="polite" className="sr-only">
        {notice}
      </p>
      <p className="fg3" style={{ fontSize: 13 }}>
        Your coding agent can override these for a single run.
      </p>
    </section>
  );
}

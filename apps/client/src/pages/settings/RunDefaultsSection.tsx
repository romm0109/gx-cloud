import { useState } from 'react';
import {
  PROVIDER_LABELS,
  PROVIDERS,
  type Autonomy,
  type UpdateSettingsBody,
} from '@graph-execution-cloud/contracts';
import { useSettings, useUpdateSettings } from '../../api/settings';
import { InlineError } from '../../components/ui';

const AUTONOMY_OPTIONS: { id: Autonomy; label: string; line: string }[] = [
  {
    id: 'ask',
    label: 'Ask me',
    line: 'Every decision comes to you. The arbiter writes the question and recommends an option.',
  },
  {
    id: 'decide',
    label: 'Decide for me',
    line: 'The arbiter decides, except abandoning the run, and logs every decision in the run and the PR.',
  },
];

export function RunDefaultsSection() {
  const settings = useSettings();
  const update = useUpdateSettings();
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const s = settings.data;
  const providers = PROVIDERS.filter((p) => p !== 'codex' || s?.features.codex);
  // While Codex is off, a saved Codex default means Claude (the server keeps the saved value).
  const provider =
    s && s.defaultProvider === 'codex' && !s.features.codex
      ? 'claude'
      : s?.defaultProvider;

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
      id="run-defaults"
      aria-labelledby="h-rd"
      className="s-card s-card-pad"
      style={{ gap: 14 }}
    >
      <h2 id="h-rd" className="s-h2">
        Run defaults
      </h2>
      {settings.error && <InlineError>{settings.error.message}</InlineError>}
      <fieldset
        className="s-options"
        disabled={!s}
        aria-describedby="default-provider-hint"
      >
        <legend className="s-label">Provider</legend>
        {providers.map((p) => (
          <label
            key={p}
            className={`s-option${provider === p ? ' is-on' : ''}`}
          >
            <input
              type="radio"
              name="default-provider"
              value={p}
              checked={provider === p}
              onChange={() => save({ defaultProvider: p })}
            />
            <span style={{ fontWeight: 600 }}>{PROVIDER_LABELS[p]}</span>
          </label>
        ))}
        <p id="default-provider-hint" className="fg3" style={{ fontSize: 13, margin: 0 }}>
          New runs use this unless your coding agent asks for another one.
        </p>
      </fieldset>
      <fieldset className="s-options" disabled={!s}>
        <legend className="s-label">Autonomy</legend>
        {AUTONOMY_OPTIONS.map((o) => (
          <label
            key={o.id}
            className={`s-option${s?.defaultAutonomy === o.id ? ' is-on' : ''}`}
          >
            <input
              type="radio"
              name="default-autonomy"
              value={o.id}
              checked={s?.defaultAutonomy === o.id}
              onChange={() => save({ defaultAutonomy: o.id })}
              aria-describedby={`autonomy-${o.id}-line`}
            />
            <span>
              <span style={{ display: 'block', fontWeight: 600 }}>
                {o.label}
              </span>
              <span
                id={`autonomy-${o.id}-line`}
                className="fg2"
                style={{ fontSize: 13 }}
              >
                {o.line}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
      <label className="s-inline-check">
        <input
          type="checkbox"
          checked={s?.defaultTaskApproval ?? false}
          disabled={!s}
          onChange={(e) => save({ defaultTaskApproval: e.target.checked })}
        />
        Approve tasks before work starts
      </label>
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

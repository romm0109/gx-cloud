// The answerable question: option cards, free text, countdown and submit.
import {
  Fragment,
  useEffect,
  useId,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { Icon } from '../../components/Icon';
import { Rich } from '../../components/ui';
import { formatMinutes, joinIds } from '../../data/status';
import type { Question } from '../../data/types';

export const OTHER = '__other';

/** What an approval answer needs: `approve`, or feedback text (same words as the API). */
export const APPROVAL_NEEDS_TEXT = 'Write what to change, or approve the tasks';

/** The label shown for questions asked before any work starts. */
export const KIND_LABEL: Partial<Record<Question['kind'], string>> = {
  clarify: 'Planning',
  approval: 'Task approval',
};

/** Minutes left, ticking down once a minute. */
export function useMinutesLeft(start: number, expiresAt?: string): number {
  const [left, setLeft] = useState(start);
  useEffect(() => {
    if (expiresAt) {
      // Counted from the deadline itself, so it reaches zero exactly when the window ends.
      const end = new Date(expiresAt).getTime();
      const tick = () =>
        setLeft(Math.max(0, Math.ceil((end - Date.now()) / 60_000)));
      tick();
      if (end <= Date.now()) return;
      const t = window.setInterval(tick, 1_000);
      return () => window.clearInterval(t);
    }
    setLeft(start);
    if (start <= 0) return;
    const t = window.setInterval(
      () => setLeft((m) => Math.max(0, m - 1)),
      60_000,
    );
    return () => window.clearInterval(t);
  }, [start, expiresAt]);
  return left;
}

/** "tasks 4, 5 and 7 are" / "task 6 is" */
export function tasksPhrase(
  ids: number[],
  verb: 'are' | 'were' = 'are',
): string {
  const single = verb === 'are' ? 'is' : 'was';
  return ids.length === 1
    ? `task ${ids[0]} ${single}`
    : `tasks ${joinIds(ids)} ${verb}`;
}

export function ExpiryBox({
  minutes,
  blocks,
}: {
  minutes: number;
  blocks: number[];
}) {
  const urgent = minutes < 15;
  return (
    <div
      role="timer"
      aria-live="polite"
      aria-atomic="true"
      className={`q-timer${urgent ? ' urgent' : ''}`}
    >
      <Icon
        name="clock"
        size={18}
        strokeWidth={2.2}
        style={{ color: 'var(--need)', marginTop: 2 }}
      />
      <div>
        <strong>
          Expires in <span className="mono">{formatMinutes(minutes)}</span>
        </strong>
        <div className="fg2">
          {blocks.length > 0
            ? `If you don't answer, ${tasksPhrase(blocks)} dropped and the rest continues.`
            : "If you don't answer in time, the run stops here."}
        </div>
      </div>
    </div>
  );
}

export interface Answer {
  optionId: string;
  label: string;
}

export function OptionCards({
  q,
  pick,
  onPick,
  text,
  onText,
  legend = 'Choose one',
  extra,
}: {
  q: Question;
  pick: string | null;
  onPick: (id: string) => void;
  text: string;
  onText: (t: string) => void;
  legend?: string;
  /** Shown after an option's card (e.g. a link). */
  extra?: (optionId: string) => ReactNode;
}) {
  const name = useId();
  const otherId = useId();
  const opts = [
    ...q.options,
    { id: OTHER, label: 'Something else…', detail: 'Write your own answer.' },
  ];
  return (
    <fieldset className="q-fieldset">
      <legend className="q-legend">{legend}</legend>
      {opts.map((o) => {
        const on = pick === o.id;
        const after = extra?.(o.id);
        return (
          <Fragment key={o.id}>
            <label className={`q-opt${on ? ' on' : ''}`}>
              <input
                type="radio"
                name={name}
                value={o.id}
                checked={on}
                onChange={() => onPick(o.id)}
              />
              <span className="q-dot" aria-hidden="true" />
              <span className="q-opt-text">
                <span className="q-opt-label">
                  <Rich text={o.label} />
                </span>
                {'recommended' in o && o.recommended && (
                  <span className="q-rec">
                    <Icon name="check" size={12} strokeWidth={2.6} />
                    Recommended
                  </span>
                )}
                <span className="q-opt-detail">
                  <Rich text={o.detail} />
                </span>
                {'recommended' in o &&
                  o.recommended &&
                  q.recommendationReason && (
                    <span className="q-opt-detail q-rec-reason">
                      <strong>Why we recommend it:</strong>{' '}
                      <Rich text={q.recommendationReason} />
                    </span>
                  )}
              </span>
            </label>
            {after}
          </Fragment>
        );
      })}
      {pick === OTHER && (
        <>
          <label
            htmlFor={otherId}
            style={{ fontSize: 13, fontWeight: 500 }}
            className="fg2"
          >
            Your answer
          </label>
          <textarea
            id={otherId}
            className="q-other"
            rows={3}
            autoFocus
            value={text}
            onChange={(e) => onText(e.target.value)}
            placeholder="e.g. Store it in the audit_log table with type = export"
          />
        </>
      )}
    </fieldset>
  );
}

/** Option + free-text state, defaulting to the recommended option. */
export function useAnswer(q: Question) {
  const initial = q.options.find((o) => o.recommended)?.id ?? null;
  const [pick, setPick] = useState<string | null>(initial);
  const [text, setText] = useState('');
  useEffect(() => {
    setPick(initial);
    setText('');
  }, [q.id, initial]);
  const valid = !!pick && (pick !== OTHER || text.trim().length > 0);
  const answer = (): Answer => ({
    optionId: pick ?? '',
    label:
      pick === OTHER
        ? text.trim()
        : (q.options.find((o) => o.id === pick)?.label ?? ''),
  });
  return { pick, setPick, text, setText, valid, answer };
}

export function SubmitButton({ disabled }: { disabled: boolean }) {
  return (
    <button type="submit" className="q-btn q-btn-primary page-action-inline" disabled={disabled}>
      Send answer
    </button>
  );
}

export function onSubmitWith(valid: boolean, fn: () => void) {
  return (e: FormEvent) => {
    e.preventDefault();
    if (valid) fn();
  };
}

// Reusable components from docs/design/claude-design-brief.md §7 (see screens/Components.dc.html).
import {
  PROVIDER_LABELS,
  type Provider,
} from '@graph-execution-cloud/contracts';
import {
  cloneElement,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { Icon, type IconName } from './Icon';
import type { StatusLook, Tone } from '../data/status';
import { formatMinutes } from '../data/status';
import { useLayoutMode } from '../layout/useLayoutMode';
import type { Evidence, Decision } from '../data/types';

/** Renders `backticked` segments in monospace. */
export function Rich({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((p, i) =>
        p.startsWith('`') && p.endsWith('`') ? (
          <span key={i} className="mono">
            {p.slice(1, -1)}
          </span>
        ) : (
          p
        ),
      )}
    </>
  );
}

export function Pill({
  tone,
  icon,
  children,
  small,
}: {
  tone: Tone | 'accent';
  icon?: IconName;
  children: ReactNode;
  small?: boolean;
}) {
  return (
    <span className={`pill tone-${tone}${small ? ' pill-sm' : ''}`}>
      {icon && <Icon name={icon} size={small ? 12 : 13} strokeWidth={2.6} />}
      {children}
    </span>
  );
}

export function StatusPill({
  look,
  small,
  suffix,
}: {
  look: StatusLook;
  small?: boolean;
  suffix?: string;
}) {
  return (
    <Pill tone={look.tone} icon={look.icon} small={small}>
      {look.label}
      {suffix}
    </Pill>
  );
}

/**
 * The compute a run has used so far: a plain line, no limit (a run has none of its own; the
 * account's daily working hours bound it). Muted while compute isn't counting.
 */
export function RunCompute({
  usedMin,
  counting = true,
}: {
  usedMin: number;
  counting?: boolean;
}) {
  return (
    <div
      className="run-compute"
      data-counting={counting ? 'true' : 'false'}
      style={{
        fontSize: 13.5,
        fontVariantNumeric: 'tabular-nums',
        whiteSpace: 'nowrap',
        color: counting ? 'var(--fg)' : 'var(--fg2)',
      }}
    >
      This run: {formatMinutes(usedMin)}
    </div>
  );
}

export interface Phase {
  key: string;
  label: string;
}

export function PhaseStrip({
  phases,
  current,
  currentLabel,
  stopped = false,
  waiting = false,
}: {
  phases: Phase[];
  current: number; // index; phases.length means all done
  currentLabel?: string;
  /**
   * The run ended at `current` (rejected, failed, cancelled): that step isn't live, and the
   * steps after it are skipped, not pending.
   */
  stopped?: boolean;
  /** The current step waits for the user: nothing moves. */
  waiting?: boolean;
}) {
  const stateOf = (i: number) => {
    if (i < current) return 'done';
    if (i === current) return stopped ? 'stopped' : 'current';
    return stopped ? 'skipped' : 'todo';
  };
  return (
    <nav aria-label="Run phases" style={{ overflowX: 'auto' }}>
      <ol className="phases">
        {phases.map((p, i) => {
          const state = stateOf(i);
          return (
            <li
              key={p.key}
              data-state={state}
              data-waiting={waiting && state === 'current' ? '' : undefined}
              aria-current={i === current ? 'step' : undefined}
              style={{ '--i': i } as CSSProperties}
            >
              <span className="phase-bar" aria-hidden="true" />
              <span>
                {state === 'skipped' && (
                  <span className="sr-only">Skipped: </span>
                )}
                {state === 'done' && <span className="sr-only">Done: </span>}
                <span>
                  {i === current && currentLabel ? currentLabel : p.label}
                </span>
              </span>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** More tasks than this share steps, so the track stays readable. */
const MAX_STEPS = 12;

/**
 * A run's tasks as a row of steps, filled as they finish. Decorative: the "3 / 7" beside it says
 * the same.
 */
export function TaskTrack({
  done,
  total,
  state,
}: {
  done: number;
  total: number;
  /** `active`: the next step pulses. `need`: it waits for the user. */
  state: 'active' | 'need' | 'ended';
}) {
  if (total <= 0) return null;
  const count = Math.min(total, MAX_STEPS);
  const filled = Math.min(count, Math.floor((done / total) * count));
  const next =
    state === 'active' ? 'is-now' : state === 'need' ? 'is-need' : undefined;
  return (
    <span
      className="track"
      aria-hidden="true"
      data-ended={state === 'ended' ? '' : undefined}
    >
      {Array.from({ length: count }, (_, i) => (
        <i
          key={i}
          className={i < filled ? 'is-done' : i === filled ? next : undefined}
        />
      ))}
    </span>
  );
}

/** The same name in the list and on the run page, so the browser moves one into the other. */
export function runTitleTransition(runId: string): CSSProperties {
  return {
    viewTransitionName: `run-title-${runId.replace(/[^\w-]/g, '_')}`,
  };
}

export function Countdown({
  minutes,
  label,
  expiredAt,
}: {
  minutes?: number;
  label?: string;
  expiredAt?: string;
}) {
  if (expiredAt) {
    return (
      <span
        className="row"
        style={{
          display: 'inline-flex',
          padding: '4px 10px',
          borderRadius: 8,
          background: 'var(--surface2)',
          color: 'var(--fg2)',
          fontSize: 13,
        }}
      >
        expired at {expiredAt}
      </span>
    );
  }
  const urgent = (minutes ?? 999) < 15;
  const text = label ?? formatMinutes(minutes ?? 0);
  return (
    <span
      role="timer"
      aria-live="polite"
      className="row"
      style={{
        display: 'inline-flex',
        gap: 6,
        padding: '4px 10px',
        borderRadius: 8,
        fontSize: 13,
        background: urgent ? 'var(--need-soft)' : 'var(--surface)',
        border: `1px solid ${urgent ? 'var(--need)' : 'var(--border)'}`,
        color: urgent ? 'var(--need-ink)' : undefined,
      }}
    >
      {urgent && <Icon name="clock" size={13} strokeWidth={2.4} />}
      expires in{' '}
      <span className="mono" style={{ fontWeight: urgent ? 700 : 600 }}>
        {text}
      </span>
    </span>
  );
}

export function CopyField({
  value,
  label,
  multiline,
  disabled,
  disabledHint,
}: {
  value: string;
  label: string;
  /** Render as a code block. Values without a line break still use the single-line row. */
  multiline?: boolean;
  /** Disable the Copy button (e.g. the value is still a placeholder). */
  disabled?: boolean;
  /** Shown under the field while `disabled`. */
  disabledHint?: string;
}) {
  const [copied, setCopied] = useState(false);
  const hintId = useId();
  const showHint = Boolean(disabled && disabledHint);
  const copy = async () => {
    if (disabled) return;
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      /* clipboard may be unavailable; still show feedback */
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1800);
  };
  const button = (
    <button
      type="button"
      onClick={copy}
      className="btn btn-sm"
      aria-live="polite"
      disabled={disabled}
      aria-describedby={showHint ? hintId : undefined}
      style={{
        flexShrink: 0,
        ...(copied && !disabled
          ? {
              borderColor: 'var(--ok)',
              background: 'var(--ok-bg)',
              color: 'var(--ok)',
              fontWeight: 600,
            }
          : {}),
      }}
    >
      {copied && !disabled ? (
        <>
          <Icon name="check" size={13} strokeWidth={2.6} /> Copied
        </>
      ) : (
        <>
          <Icon name="copy" size={13} /> Copy
        </>
      )}
    </button>
  );
  const hint = showHint ? (
    <p
      id={hintId}
      className="fg3 copy-field-hint"
      style={{ fontSize: 12.5, margin: '6px 0 0' }}
    >
      {disabledHint}
    </p>
  ) : null;

  if (multiline && value.includes('\n')) {
    return (
      <div className="copy-field copy-field-multi">
        <div style={{ position: 'relative' }}>
          <pre className="code" aria-label={label} style={{ paddingRight: 88 }}>
            {value}
          </pre>
          <div style={{ position: 'absolute', top: 6, right: 6 }}>{button}</div>
        </div>
        {hint}
      </div>
    );
  }
  return (
    <div className="copy-field copy-field-single">
      <div
        className="row copy-field-row"
        style={{ gap: 8, alignItems: 'center' }}
      >
        {multiline ? (
          <pre className="code grow" aria-label={label} style={{ minWidth: 0 }}>
            {value}
          </pre>
        ) : (
          <input
            className="input mono grow"
            readOnly
            aria-label={label}
            value={value}
            onFocus={(e) => e.currentTarget.select()}
            style={{
              background: 'var(--code-bg)',
              fontSize: 12.5,
              minWidth: 0,
            }}
          />
        )}
        {button}
      </div>
      {hint}
    </div>
  );
}

export function EvidenceBlock({
  evidence,
  compact,
}: {
  evidence: Evidence;
  compact?: boolean;
}) {
  return (
    <figure
      style={{
        margin: 0,
        border: '1px solid var(--border)',
        borderRadius: 10,
        overflow: 'hidden',
        background: 'var(--code-bg)',
      }}
    >
      <figcaption
        className="row"
        style={{
          padding: '8px 12px',
          borderBottom: '1px solid var(--border)',
          background: 'var(--surface)',
          fontSize: 12,
        }}
      >
        <span
          className="mono grow"
          style={{
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
          }}
        >
          {evidence.path}
        </span>
        <span className="mono fg3">{evidence.lines}</span>
        {!compact && (
          <a
            className="btn btn-sm"
            href="#"
            onClick={(e) => e.preventDefault()}
          >
            Open on GitHub
          </a>
        )}
      </figcaption>
      <pre
        className="mono"
        style={{
          margin: 0,
          padding: '8px 0',
          fontSize: 12,
          lineHeight: 1.7,
          color: 'var(--fg2)',
          overflowX: 'auto',
        }}
      >
        {evidence.snippet.map((l) => (
          <span
            key={l.n}
            style={{
              display: 'block',
              padding: '0 12px',
              background: l.hl ? 'var(--hl)' : undefined,
              color: l.hl ? 'var(--fg)' : undefined,
            }}
          >
            <span
              style={{
                display: 'inline-block',
                width: 26,
                color: l.hl ? 'var(--warn)' : 'var(--fg3)',
              }}
            >
              {l.n}
            </span>
            {l.code}
          </span>
        ))}
      </pre>
    </figure>
  );
}

export function DecisionRow({ d }: { d: Decision }) {
  return (
    <li
      className="row wrap"
      style={{
        alignItems: 'flex-start',
        gap: '8px 16px',
        padding: '14px 16px',
      }}
    >
      <span
        className="mono fg3"
        style={{ flex: 'none', width: 32, fontSize: 12, paddingTop: 2 }}
      >
        #{d.taskId}
      </span>
      <div
        style={{
          flex: '1 1 300px',
          display: 'flex',
          flexDirection: 'column',
          gap: 4,
        }}
      >
        <strong style={{ fontWeight: 600 }}>{d.question}</strong>
        <span className="fg2" style={{ fontSize: 13 }}>
          <Rich text={d.outcome} />
        </span>
      </div>
      {d.by === 'open' && (
        <Pill tone="need-line" icon="wait">
          Waiting for you
        </Pill>
      )}
      {d.by === 'Arbiter' && (
        <Pill tone="neu" icon="scale">
          Decided by Arbiter
        </Pill>
      )}
      {d.by === 'You' && (
        <Pill tone="accent" icon="check">
          Decided by you
        </Pill>
      )}
    </li>
  );
}

export function EmptyState({
  title,
  children,
  action,
  icon,
}: {
  title: string;
  children?: ReactNode;
  action?: ReactNode;
  icon?: IconName;
}) {
  return (
    <div
      style={{
        padding: '28px 20px 32px',
        textAlign: 'center',
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        alignItems: 'center',
      }}
    >
      {icon && <Icon name={icon} size={22} style={{ color: 'var(--fg3)' }} />}
      <strong style={{ fontWeight: 500 }}>{title}</strong>
      {children && (
        <span className="fg2" style={{ fontSize: 13, maxWidth: 440 }}>
          {children}
        </span>
      )}
      {action}
    </div>
  );
}

export function Skeleton({
  lines = 3,
  label = 'Loading',
}: {
  lines?: number;
  label?: string;
}) {
  const widths = ['55%', '80%', '35%', '68%', '45%'];
  return (
    <div
      aria-busy="true"
      aria-label={label}
      className="card"
      style={{ padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}
    >
      {Array.from({ length: lines }, (_, i) => (
        <div
          key={i}
          className="skel"
          style={{ width: widths[i % widths.length] }}
        />
      ))}
    </div>
  );
}

export function InlineError({
  children,
  action,
}: {
  children: ReactNode;
  action?: ReactNode;
}) {
  return (
    <p role="alert" className="alert alert-err">
      <Icon name="alert" size={15} strokeWidth={2.2} />
      <span className="grow">{children}</span>
      {action}
    </p>
  );
}

/** A PR's number, linking to GitHub in a new tab when the URL is known. */
/** React key of a PR row: a sliced run has one PR per slice per repo. */
export const prKey = (pr: { repo: string; slice?: number }) =>
  `${pr.repo}:${pr.slice ?? 'run'}`;

/** `(n/N)` before a slice PR (n = slice number, N = slices with a PR), else nothing. */
export function SliceTag({
  pr,
  prs,
}: {
  pr: { slice?: number };
  prs: Array<{ slice?: number }>;
}) {
  if (pr.slice === undefined) return null;
  const total = new Set(prs.map((p) => p.slice)).size;
  return (
    <span className="fg3">
      ({pr.slice}/{total}){' '}
    </span>
  );
}

export function PrLink({
  pr,
}: {
  pr: { repo: string; number?: number; url?: string };
}) {
  if (!pr.number) return null;
  if (!pr.url) return <span>#{pr.number}</span>;
  return (
    <a
      href={pr.url}
      target="_blank"
      rel="noreferrer"
      aria-label={`${pr.repo} pull request #${pr.number}`}
    >
      #{pr.number}
    </a>
  );
}

export function PrStatus({
  status,
  noPr,
}: {
  status: 'ready' | 'draft' | 'pending';
  /** Why a pending PR will never open: the run ended without one. */
  noPr?: string;
}) {
  if (status === 'ready')
    return (
      <Pill tone="ok" icon="check" small>
        Ready for review
      </Pill>
    );
  if (status === 'draft')
    return (
      <Pill tone="neu" small>
        Draft
      </Pill>
    );
  return (
    <span className="fg3" style={{ fontSize: 12.5 }}>
      {noPr ?? 'Opens when tasks finish'}
    </span>
  );
}

export function SectionCard({
  title,
  sub,
  actions,
  children,
  id,
  style,
}: {
  title: ReactNode;
  sub?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  id?: string;
  style?: React.CSSProperties;
}) {
  const hid = id ? `${id}-title` : undefined;
  return (
    <section className="card" aria-labelledby={hid} id={id} style={style}>
      <div className="card-h">
        <h2 id={hid}>
          {title}
          {sub && <span className="sub"> · {sub}</span>}
        </h2>
        {actions}
      </div>
      {children}
    </section>
  );
}

/** The run's coding agent, "Claude" or "Codex", as a chip (run page header, runs list). */
export function ProviderChip({ provider }: { provider?: Provider }) {
  const label = PROVIDER_LABELS[provider ?? 'claude'];
  return (
    <span
      className="chip"
      data-testid="provider-chip"
      title={`Runs on ${label}`}
    >
      {label}
    </span>
  );
}

const POPOVER_MARGIN = 16;
const POPOVER_GAP = 8;
const HOVER_OPEN_MS = 100;
const HOVER_CLOSE_MS = 200;

/**
 * A popover anchored to its trigger, in a portal with `position: fixed`. Hover (mouse) opens it
 * after a short delay and closes it again when the pointer leaves both; click, tap, Enter or
 * Space pin it open and move focus into it.
 */
export function Popover({
  trigger,
  title,
  children,
  placement = 'bottom',
}: {
  trigger: ReactElement<Record<string, unknown>>;
  title: string;
  children: ReactNode;
  placement?: 'bottom' | 'top';
}) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const mode = useRef<'hover' | 'click'>('click');
  const anchorRef = useRef<HTMLSpanElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const closeTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const layout = useLayoutMode();
  const id = useId();
  const titleId = `${id}-title`;
  const dialogId = `${id}-dialog`;

  const clearTimers = () => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
  };
  const close = useCallback((returnFocus: boolean) => {
    clearTimeout(openTimer.current);
    clearTimeout(closeTimer.current);
    setOpen(false);
    setPos(null);
    if (returnFocus) {
      (anchorRef.current?.firstElementChild as HTMLElement | null)?.focus();
    }
  }, []);
  useEffect(() => clearTimers, []);
  // A layout-mode change closes the popover (PRD 8.5).
  const firstMode = useRef(layout);
  useEffect(() => {
    if (firstMode.current === layout) return;
    firstMode.current = layout;
    close(false);
  }, [layout, close]);

  const place = useCallback(() => {
    const a = anchorRef.current?.getBoundingClientRect();
    const d = dialogRef.current?.getBoundingClientRect();
    if (!a || !d) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const above = a.top - POPOVER_GAP - d.height;
    const below = a.bottom + POPOVER_GAP;
    const fitsAbove = above >= POPOVER_MARGIN;
    const fitsBelow = below + d.height <= vh - POPOVER_MARGIN;
    const preferTop = placement === 'top';
    const useTop = preferTop
      ? fitsAbove || !fitsBelow
      : !fitsBelow && fitsAbove;
    const top = useTop ? above : below;
    // Rail mode: stay inside the controls half, never across the fold.
    let minX = POPOVER_MARGIN;
    let maxX = vw - POPOVER_MARGIN;
    if (layout === 'rail') {
      const half = vw / 2;
      if (document.documentElement.dataset.controls === 'left')
        maxX = Math.min(maxX, half - 12);
      else minX = Math.max(minX, half + 12);
    }
    const maxLeft = Math.max(minX, maxX - d.width);
    const left = Math.min(
      Math.max(a.left + a.width / 2 - d.width / 2, minX),
      maxLeft,
    );
    setPos((p) => (p && p.top === top && p.left === left ? p : { top, left }));
  }, [placement, layout]);

  useLayoutEffect(() => {
    if (!open) return;
    place();
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver(() => place());
    if (ro) {
      if (anchorRef.current) ro.observe(anchorRef.current);
      if (dialogRef.current) ro.observe(dialogRef.current);
    }
    return () => {
      ro?.disconnect();
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close(true);
    };
    const onDown = (e: PointerEvent) => {
      const t = e.target as Node;
      if (anchorRef.current?.contains(t) || dialogRef.current?.contains(t))
        return;
      close(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('pointerdown', onDown);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('pointerdown', onDown);
    };
  }, [open, close]);

  // Focus moves into the dialog when it was opened by click, tap or keyboard.
  useEffect(() => {
    if (open && mode.current === 'click') dialogRef.current?.focus();
  }, [open]);

  const onTriggerEnter = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    clearTimeout(closeTimer.current);
    if (open) return;
    openTimer.current = setTimeout(() => {
      mode.current = 'hover';
      setOpen(true);
    }, HOVER_OPEN_MS);
  };
  const onLeave = (e: React.PointerEvent) => {
    if (e.pointerType !== 'mouse') return;
    clearTimeout(openTimer.current);
    if (open && mode.current === 'hover') {
      closeTimer.current = setTimeout(() => close(false), HOVER_CLOSE_MS);
    }
  };
  const onBlur = (e: React.FocusEvent) => {
    const next = e.relatedTarget as Node | null;
    if (!open || mode.current !== 'click') return;
    if (
      next &&
      (anchorRef.current?.contains(next) || dialogRef.current?.contains(next))
    )
      return;
    if (!next) {
      // Focus went to nothing (tabbed out of the page, or a click on the page,
      // which pointerdown handles): re-check once focus has settled.
      setTimeout(() => {
        const active = document.activeElement;
        if (
          active &&
          (anchorRef.current?.contains(active) ||
            dialogRef.current?.contains(active))
        )
          return;
        close(false);
      }, 0);
      return;
    }
    close(false);
  };
  const onTriggerClick = () => {
    clearTimers();
    if (open && mode.current === 'click') {
      close(true);
      return;
    }
    mode.current = 'click';
    if (open) dialogRef.current?.focus();
    else setOpen(true);
  };

  const original = trigger.props.onClick as ((e: unknown) => void) | undefined;
  const el = cloneElement(trigger, {
    'aria-expanded': open,
    'aria-haspopup': 'dialog',
    'aria-controls': open ? dialogId : undefined,
    onClick: (e: unknown) => {
      original?.(e);
      onTriggerClick();
    },
  });

  return (
    <>
      <span
        ref={anchorRef}
        className="popover-anchor"
        onPointerEnter={onTriggerEnter}
        onPointerLeave={onLeave}
        onBlur={onBlur}
      >
        {el}
      </span>
      {open &&
        createPortal(
          <div
            ref={dialogRef}
            id={dialogId}
            role="dialog"
            aria-labelledby={titleId}
            tabIndex={-1}
            className="popover"
            data-sheet={layout === 'phone' ? 'true' : undefined}
            style={{
              position: 'fixed',
              top: pos?.top ?? 0,
              left: pos?.left ?? 0,
              visibility: pos ? 'visible' : 'hidden',
            }}
            onPointerEnter={() => clearTimeout(closeTimer.current)}
            onPointerLeave={onLeave}
            onBlur={onBlur}
          >
            <h2 id={titleId} className="popover-title">
              {title}
            </h2>
            {children}
          </div>,
          document.body,
        )}
    </>
  );
}

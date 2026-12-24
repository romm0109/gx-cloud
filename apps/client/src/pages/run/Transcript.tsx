// The task panel's Transcript tab: a readable, virtualised, infinitely scrolling list of steps.
import type { TranscriptStep } from '@graph-execution-cloud/contracts';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { apiUrl } from '../../api/client';
import { useTranscriptSteps } from '../../api/runs';
import { Rich } from '../../components/ui';

const BOTTOM_PX = 40;
const TOP_PX = 200;

type Row =
  | { key: string; type: 'edge'; more: boolean }
  | { key: string; type: 'header'; source: string }
  | { key: string; type: 'step'; step: TranscriptStep };

/** Backtick spans as `<code>`. */
function Code({ text }: { text: string }): ReactNode {
  return text
    .split(/(`[^`]+`)/g)
    .map((p, i) =>
      p.startsWith('`') && p.endsWith('`') && p.length > 2 ? (
        <code key={i}>{p.slice(1, -1)}</code>
      ) : (
        <Fragment key={i}>{p}</Fragment>
      ),
    );
}

function StatusIcon({ status }: { status?: TranscriptStep['status'] }) {
  if (status === 'running')
    return <span role="img" aria-label="Running" className="ts-spinner" />;
  if (status === 'error')
    return (
      <span role="img" aria-label="Failed" className="ts-failed">
        ✕
      </span>
    );
  if (status === 'ok')
    return (
      <span role="img" aria-label="Done" className="ts-ok">
        ✓
      </span>
    );
  return <span aria-hidden="true" className="ts-icon-gap" />;
}

function StepLine({
  step,
  expanded,
  toggle,
}: {
  step: TranscriptStep;
  expanded: ReadonlySet<number>;
  toggle: (seq: number) => void;
}) {
  if (step.kind === 'message')
    return (
      <div className="ts-step ts-message">
        <Rich text={step.text} />
      </div>
    );
  const kids = step.children?.length ? step.children : undefined;
  const expandable = Boolean(step.output || kids);
  const open = expandable && expanded.has(step.seq);
  const content = (
    <>
      <StatusIcon status={step.status} />
      <span className="ts-text">
        <Code text={step.text} />
      </span>
      {(step.added !== undefined || step.deleted !== undefined) && (
        <span className="ts-delta mono">
          {step.added !== undefined && (
            <span className="ts-add">+{step.added}</span>
          )}{' '}
          {step.deleted !== undefined && (
            <span className="ts-del">−{step.deleted}</span>
          )}
        </span>
      )}
    </>
  );
  return (
    <div className={`ts-step ts-${step.kind}`}>
      {expandable ? (
        <button
          type="button"
          className="ts-line"
          aria-expanded={open}
          onClick={() => toggle(step.seq)}
        >
          <span className="ts-chevron" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
          {content}
        </button>
      ) : (
        <div className="ts-line">{content}</div>
      )}
      {open && step.output && (
        <pre className="ts-output mono">{step.output}</pre>
      )}
      {open && step.output && step.outputTruncated && (
        <p className="ts-truncated">
          Output shortened. Download the raw log for all of it.
        </p>
      )}
      {open && kids && (
        <div className="ts-children">
          {kids.map((c) => (
            <StepLine
              key={c.seq}
              step={c}
              expanded={expanded}
              toggle={toggle}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function TranscriptList({
  steps,
  hasEarlier,
  fetchEarlier,
  isFetchingEarlier,
}: {
  steps: TranscriptStep[];
  hasEarlier: boolean;
  fetchEarlier: () => void;
  isFetchingEarlier: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [atBottom, setAtBottom] = useState(true);
  const [newSteps, setNewSteps] = useState(0);
  const atBottomRef = useRef(true);
  const fetching = useRef(false);

  const stepRows = useRowsMemo(steps);
  // The first row says whether earlier steps are coming or this is the start.
  const rows = useMemo<Row[]>(
    () => [{ key: 'edge', type: 'edge', more: hasEarlier }, ...stepRows],
    [stepRows, hasEarlier],
  );
  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => 28,
    overscan: 12,
    getItemKey: (i) => rows[i]!.key,
  });

  const toggle = useCallback((seq: number) => {
    setExpanded((cur) => {
      const next = new Set(cur);
      if (!next.delete(seq)) next.add(seq);
      return next;
    });
  }, []);

  const setBottom = (v: boolean) => {
    atBottomRef.current = v;
    setAtBottom(v);
    if (v) setNewSteps(0);
  };

  const scrollToEnd = () => {
    if (rows.length)
      virtualizer.scrollToIndex(rows.length - 1, { align: 'end' });
    // Rows grow once measured, so settle on the real bottom a frame later.
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el && atBottomRef.current) el.scrollTop = el.scrollHeight;
    });
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    const bottom =
      virtualizer.getTotalSize() - el.scrollTop - el.clientHeight <= BOTTOM_PX;
    if (bottom !== atBottomRef.current) setBottom(bottom);
    if (
      el.scrollTop < TOP_PX &&
      hasEarlier &&
      !isFetchingEarlier &&
      !fetching.current
    ) {
      fetching.current = true;
      fetchEarlier();
    }
  };

  // What the previous render held, to tell appended steps from earlier ones.
  const prev = useRef<{ first?: number; maxSeq: number } | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const firstKey = steps[0]?.seq;
    const maxSeq = steps.length ? steps[steps.length - 1]!.seq : -1;
    const before = prev.current;
    prev.current = { first: firstKey, maxSeq };
    if (!before) {
      scrollToEnd();
      return;
    }
    if (before.first !== undefined && firstKey !== before.first) {
      // Earlier steps were added above: keep the first-visible row where it was.
      // Anchor on the step, not its row: the old first row may have been a source header.
      const k = rows.findIndex((r) => r.key === `s${before.first}`);
      const start = virtualizer.measurementsCache[k]?.start;
      if (el && k > 0 && start !== undefined) {
        const target = el.scrollTop + start;
        el.scrollTop = target;
        virtualizer.scrollToOffset(target);
      }
      fetching.current = false;
    }
    if (maxSeq > before.maxSeq) {
      if (atBottomRef.current) scrollToEnd();
      else
        setNewSteps(
          (n) => n + steps.filter((s) => s.seq > before.maxSeq).length,
        );
    } else if (atBottomRef.current) {
      scrollToEnd();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [steps]);

  // Keep pinned to the bottom when rows resize (measuring, expanding output).
  const totalSize = virtualizer.getTotalSize();
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && atBottomRef.current) el.scrollTop = el.scrollHeight;
  }, [totalSize]);

  // Sitting at the top without a scroll event (wheel at scrollTop 0): load more.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !hasEarlier || isFetchingEarlier || fetching.current) return;
    const short = el.scrollHeight <= el.clientHeight + TOP_PX;
    if (el.scrollTop < TOP_PX && (short || !atBottomRef.current)) {
      fetching.current = true;
      fetchEarlier();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [steps, hasEarlier, isFetchingEarlier]);

  // A fetch that brought nothing new still releases the guard.
  useLayoutEffect(() => {
    if (!isFetchingEarlier) fetching.current = false;
  }, [isFetchingEarlier]);

  const jump = () => {
    scrollToEnd();
    setBottom(true);
  };

  return (
    <div className="ts-wrap">
      <div
        ref={scrollRef}
        role="log"
        aria-label="Agent transcript"
        className="ts-log"
        onScroll={onScroll}
      >
        <div
          style={{ height: virtualizer.getTotalSize(), position: 'relative' }}
        >
          {virtualizer.getVirtualItems().map((v) => {
            const row = rows[v.index];
            if (!row) return null;
            return (
              <div
                key={v.key}
                data-index={v.index}
                ref={virtualizer.measureElement}
                className="ts-row"
                style={{ transform: `translateY(${v.start}px)` }}
              >
                {row.type === 'edge' ? (
                  <p className="ts-edge">
                    {row.more
                      ? 'Loading earlier steps…'
                      : 'Start of the transcript'}
                  </p>
                ) : row.type === 'header' ? (
                  <div className="ts-source" role="heading" aria-level={4}>
                    {row.source}
                  </div>
                ) : (
                  <StepLine
                    step={row.step}
                    expanded={expanded}
                    toggle={toggle}
                  />
                )}
              </div>
            );
          })}
        </div>
      </div>
      {!atBottom && (
        <button type="button" className="ts-jump btn" onClick={jump}>
          {newSteps === 0
            ? 'Jump to latest'
            : `${newSteps} new ${newSteps === 1 ? 'step' : 'steps'} ↓`}
        </button>
      )}
    </div>
  );
}

function useRowsMemo(steps: TranscriptStep[]): Row[] {
  const ref = useRef<{ steps: TranscriptStep[]; rows: Row[] }>({
    steps: [],
    rows: [],
  });
  if (ref.current.steps !== steps) {
    const rows: Row[] = [];
    steps.forEach((s, i) => {
      if (s.source && s.source !== steps[i - 1]?.source)
        rows.push({ key: `h${s.seq}`, type: 'header', source: s.source });
      rows.push({ key: `s${s.seq}`, type: 'step', step: s });
    });
    ref.current = { steps, rows };
  }
  return ref.current.rows;
}

export function Transcript({
  runId,
  apiTaskId,
  live,
  enabled,
  sampleSteps,
  emptyText = 'No transcript yet.',
}: {
  runId?: string;
  apiTaskId?: string;
  live: boolean;
  enabled: boolean;
  /** A preview task's steps; shown without fetching. */
  sampleSteps?: TranscriptStep[];
  emptyText?: string;
}) {
  const real = !sampleSteps && Boolean(runId && apiTaskId);
  const q = useTranscriptSteps(runId, real ? apiTaskId : undefined, {
    enabled: enabled && real,
    live,
  });
  const steps = sampleSteps ?? q.steps;

  if (!steps.length)
    return (
      <p className="fg3">
        {real
          ? q.isPending
            ? 'Loading the transcript…'
            : q.isError
              ? 'The transcript couldn’t be loaded.'
              : emptyText
          : emptyText}
      </p>
    );
  return (
    <div className="ts">
      <TranscriptList
        steps={steps}
        hasEarlier={real && q.hasEarlier}
        fetchEarlier={q.fetchEarlier}
        isFetchingEarlier={q.isFetchingEarlier}
      />
      {real && q.total > 0 && (
        <a
          className="ts-download"
          href={apiUrl(
            `/api/v1/runs/${encodeURIComponent(runId!)}/tasks/${encodeURIComponent(apiTaskId!)}/transcript/raw`,
          )}
          download
        >
          Download raw log
        </a>
      )}
    </div>
  );
}

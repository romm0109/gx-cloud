// Live task graph. Reproduces the graph-execution renderer (graph.js / graph.css):
// 220×64 cards, left-to-right layers (gapX 56, gapY 24, pad 24), bezier edges with arrowheads,
// flowing dashed edge into a running task, dotted grid and zoom bar. Adds the proposed
// s-escalated node, blocked edges, and a focusable button overlay for keyboard access.
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import type { Task } from '../data/types';
import { isWaiting, taskLook } from '../data/status';

const W = 220;
const H = 64;
const GAP_X = 56;
const GAP_Y = 24;
const PAD = 24;

interface Placed {
  task: Task;
  layer: number;
  row: number;
  x: number;
  y: number;
}

export function layoutGraph(tasks: Task[]) {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const layerOf = new Map<number, number>();
  const visit = (t: Task): number => {
    const cached = layerOf.get(t.id);
    if (cached !== undefined) return cached;
    const l = t.deps.length
      ? 1 +
        Math.max(...t.deps.map((d) => (byId.get(d) ? visit(byId.get(d)!) : -1)))
      : 0;
    layerOf.set(t.id, l);
    return l;
  };
  tasks.forEach(visit);

  const layers: Task[][] = [];
  tasks.forEach((t) => {
    const l = layerOf.get(t.id)!;
    (layers[l] ??= []).push(t);
  });

  // Order each layer by the mean row of its parents (barycenter), then by id.
  const rowOf = new Map<number, number>();
  layers.forEach((layer) => {
    layer.sort((a, b) => {
      const bary = (t: Task) =>
        t.deps.length
          ? t.deps.reduce((s, d) => s + (rowOf.get(d) ?? 0), 0) / t.deps.length
          : 0;
      return bary(a) - bary(b) || a.id - b.id;
    });
    layer.forEach((t, i) => rowOf.set(t.id, i));
  });

  const maxRows = Math.max(1, ...layers.map((l) => l.length));
  const colH = maxRows * H + (maxRows - 1) * GAP_Y;
  const placed = new Map<number, Placed>();
  layers.forEach((layer, li) => {
    const h = layer.length * H + (layer.length - 1) * GAP_Y;
    const off = (colH - h) / 2;
    layer.forEach((t, ri) => {
      placed.set(t.id, {
        task: t,
        layer: li,
        row: ri,
        x: PAD + li * (W + GAP_X),
        y: PAD + off + ri * (H + GAP_Y),
      });
    });
  });

  const width = PAD * 2 + layers.length * W + (layers.length - 1) * GAP_X;
  const height = PAD * 2 + colH;
  return { placed, layers, width, height };
}

function edgeClass(from: Task, to: Task) {
  if (isWaiting(to)) return 'blocked';
  if (to.state === 'dropped') return '';
  if (from.state === 'merged')
    return to.state === 'running' ? 'ok active' : 'ok';
  return '';
}

function truncate(s: string, n: number) {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function nodeLines(t: Task) {
  const base = `${t.provider}${t.elapsed ? ` · ${t.elapsed}` : ''}`;
  if (isWaiting(t))
    return { detail: `waiting on #${t.waitingOn ?? t.deps[0]}`, meta: '' };
  switch (t.state) {
    case 'escalated':
      return {
        badge: 'needs decision',
        detail: 'waiting for you',
        meta: t.elapsed ? ` · ${t.elapsed}` : '',
      };
    case 'validating':
      return { detail: 'checking ', meta: t.elapsed ? `· ${t.elapsed}` : '' };
    case 'merging':
      return { detail: 'merging ', meta: t.elapsed ? `· ${t.elapsed}` : '' };
    case 'dropped':
      return { detail: 'dropped', meta: '' };
    case 'not_done':
      return { detail: 'not done · cap', meta: '' };
    default:
      return { meta: base };
  }
}

function Node({ p, selected }: { p: Placed; selected: boolean }) {
  const t = p.task;
  const look = taskLook(t);
  const spinning =
    t.state === 'running' || t.state === 'validating' || t.state === 'merging';
  const hollow = ['not_started', 'dropped', 'not_done'].includes(t.state);
  const { badge, detail, meta } = nodeLines(t);
  return (
    <g
      className={`node ${look.cls}${selected ? ' sel' : ''}`}
      transform={`translate(${p.x} ${p.y})`}
    >
      <rect width={W} height={H} rx={8} />
      {spinning ? (
        <g transform="translate(22 24)">
          <path
            className="spin"
            d="M0 -5 A5 5 0 1 1 -5 0"
            fill="none"
            stroke="var(--c)"
            strokeWidth={2}
          />
        </g>
      ) : (
        <rect
          className={`mark${hollow ? ' hollow' : ''}`}
          x={18}
          y={20}
          width={8}
          height={8}
          rx={2}
        />
      )}
      <text className="ttl" x={34} y={28}>
        {/* With a badge only ~80px are free: 13px UI text fits ~11 chars. */}
        {truncate(t.title, badge ? 11 : 24)}
      </text>
      {badge && (
        <text className="badge" x={208} y={28} textAnchor="end">
          {badge}
        </text>
      )}
      <text className="meta" x={16} y={49}>
        {detail && <tspan className="detail">{detail}</tspan>}
        {meta}
      </text>
      {t.diff && (
        <text className="meta" x={208} y={49} textAnchor="end">
          <tspan className="add">+{t.diff.added}</tspan>
          <tspan className="del"> −{t.diff.deleted}</tspan>
        </text>
      )}
    </g>
  );
}

export function TaskGraph({
  tasks,
  selectedId,
  onSelect,
  height = 300,
}: {
  tasks: Task[];
  selectedId?: number;
  onSelect: (id: number) => void;
  height?: number;
}) {
  const {
    placed,
    layers,
    width,
    height: gh,
  } = useMemo(() => layoutGraph(tasks), [tasks]);
  const [zoom, setZoom] = useState(1);
  const [focusId, setFocusId] = useState<number>(selectedId ?? tasks[0]?.id);
  const canvasRef = useRef<HTMLDivElement>(null);
  const btnRefs = useRef(new Map<number, HTMLButtonElement>());
  const drag = useRef<{ x: number; y: number; sl: number; st: number } | null>(
    null,
  );
  const [dragging, setDragging] = useState(false);

  const clampZoom = (z: number) =>
    Math.min(2, Math.max(0.4, Math.round(z * 100) / 100));
  const fit = () => {
    const el = canvasRef.current;
    if (!el) return;
    setZoom(
      clampZoom(
        Math.min(
          (el.clientWidth - 16) / width,
          (el.clientHeight - 16) / gh,
          1.25,
        ),
      ),
    );
  };

  // On first render, shrink a graph wider than its card so every task is visible
  // (never below 0.75, where card text gets hard to read).
  useLayoutEffect(() => {
    const el = canvasRef.current;
    if (!el || width <= el.clientWidth - 16) return;
    setZoom(clampZoom(Math.max(0.75, (el.clientWidth - 16) / width)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const moveFocus = (id: number) => {
    setFocusId(id);
    btnRefs.current.get(id)?.focus();
  };

  const onKey = (e: KeyboardEvent<HTMLButtonElement>, p: Placed) => {
    let next: Placed | undefined;
    if (e.key === 'ArrowDown')
      next = placed.get(layers[p.layer][p.row + 1]?.id ?? -1);
    else if (e.key === 'ArrowUp')
      next = placed.get(layers[p.layer][p.row - 1]?.id ?? -1);
    else if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
      const col = layers[p.layer + (e.key === 'ArrowRight' ? 1 : -1)];
      if (col) {
        next = col
          .map((t) => placed.get(t.id)!)
          .reduce((best, c) =>
            Math.abs(c.y - p.y) < Math.abs(best.y - p.y) ? c : best,
          );
      }
    } else if (e.key === 'Home') next = placed.get(layers[0][0].id);
    else if (e.key === 'End') {
      const last = layers[layers.length - 1];
      next = placed.get(last[last.length - 1].id);
    } else return;
    e.preventDefault();
    if (next) moveFocus(next.task.id);
  };

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button')) return;
    const el = canvasRef.current!;
    drag.current = {
      x: e.clientX,
      y: e.clientY,
      sl: el.scrollLeft,
      st: el.scrollTop,
    };
    el.setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const el = canvasRef.current!;
    el.scrollLeft = d.sl - (e.clientX - d.x);
    el.scrollTop = d.st - (e.clientY - d.y);
  };
  const endDrag = () => {
    drag.current = null;
    setDragging(false);
  };

  const edges = tasks.flatMap((t) =>
    t.deps
      .filter((d) => placed.has(d))
      .map((d) => {
        const a = placed.get(d)!;
        const b = placed.get(t.id)!;
        const x1 = a.x + W;
        const y1 = a.y + H / 2;
        const x2 = b.x - 7;
        const y2 = b.y + H / 2;
        const mx = x1 + 28;
        return {
          key: `${d}-${t.id}`,
          cls: edgeClass(a.task, t),
          d: `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`,
          arrow: `M${x2} ${y2 - 4} L${x2 + 7} ${y2} L${x2} ${y2 + 4} Z`,
        };
      }),
  );

  const done = tasks.filter((t) => t.state === 'merged').length;

  return (
    <div className="gx-graph" style={{ position: 'relative' }}>
      <div
        ref={canvasRef}
        className={`gx-canvas${dragging ? ' dragging' : ''}`}
        style={{ height }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      >
        <div
          role="group"
          aria-label={`Task graph, ${tasks.length} tasks, ${done} done. Arrow keys move between tasks, Enter opens a task.`}
          style={{
            position: 'relative',
            width: width * zoom,
            height: gh * zoom,
            margin: `${Math.max(0, (height - gh * zoom) / 2 - 8)}px auto 0`,
          }}
        >
          <div
            style={{
              transform: `scale(${zoom})`,
              transformOrigin: '0 0',
              width,
              height: gh,
              position: 'absolute',
            }}
          >
            <svg
              width={width}
              height={gh}
              viewBox={`0 0 ${width} ${gh}`}
              aria-hidden="true"
            >
              {edges.map((e) => (
                <g key={e.key}>
                  <path className={`edge ${e.cls}`} d={e.d} />
                  <path className={`arrow ${e.cls}`} d={e.arrow} />
                </g>
              ))}
              {[...placed.values()].map((p) => (
                <Node
                  key={p.task.id}
                  p={p}
                  selected={p.task.id === selectedId}
                />
              ))}
            </svg>
            {[...placed.values()].map((p) => {
              const t = p.task;
              const wait = isWaiting(t)
                ? `Waiting on task ${t.waitingOn ?? t.deps[0]}`
                : taskLook(t).label;
              return (
                <button
                  key={t.id}
                  ref={(el) => {
                    if (el) btnRefs.current.set(t.id, el);
                    else btnRefs.current.delete(t.id);
                  }}
                  type="button"
                  className="gx-hit"
                  tabIndex={t.id === focusId ? 0 : -1}
                  aria-label={`Task ${t.id}, ${t.title}, ${wait}`}
                  aria-pressed={t.id === selectedId}
                  onClick={() => {
                    setFocusId(t.id);
                    onSelect(t.id);
                  }}
                  onKeyDown={(e) => onKey(e, p)}
                  onFocus={() => setFocusId(t.id)}
                  style={{ left: p.x, top: p.y, width: W, height: H }}
                />
              );
            })}
          </div>
        </div>
      </div>
      <div className="zoombar" role="toolbar" aria-label="Zoom">
        <button
          type="button"
          aria-label="Zoom out"
          onClick={() => setZoom((z) => clampZoom(z - 0.1))}
        >
          −
        </button>
        <button
          type="button"
          aria-label="Zoom in"
          onClick={() => setZoom((z) => clampZoom(z + 0.1))}
        >
          +
        </button>
        <button type="button" onClick={fit}>
          Fit
        </button>
        <button type="button" onClick={() => setZoom(1)}>
          1:1
        </button>
      </div>
    </div>
  );
}

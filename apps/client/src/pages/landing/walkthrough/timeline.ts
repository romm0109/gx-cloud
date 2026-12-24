// The walkthrough's script: what every node, edge, chip and overlay shows at time `t` (ms from
// the start), and where the camera is. Pure data and functions, no DOM, so it is fully testable.
// Spec: docs/prd/landing-walkthrough.md ("Timeline").

/** Where each chapter starts. */
export const CHAPTERS = [0, 4500, 9000, 14500, 19000, 23500, 30000] as const;
export const END = 37500;
export const CHAPTER_NAMES = ['PRD', 'Graph', 'Sandbox', 'Decision', 'Checks', 'Review', 'PR'] as const;

/** The design canvas the stage is drawn on, scaled to the stage's width. */
export const CANVAS_W = 1232;
export const CANVAS_H = 720;
/** The world the graph lives in, centred on the canvas. */
export const WORLD_W = 1200;
export const WORLD_H = 700;

export type NodeId =
  | 'prd' | 'schema' | 'auth' | 'emails' | 'api' | 'ui' | 'review' | 'pr' | 'rsec' | 'rsty';
export type NodeState =
  | 'hid' | 'idle' | 'running' | 'waiting' | 'needs' | 'fixing' | 'done' | 'scan' | 'found' | 'advice' | 'ok';

export interface NodeDef {
  id: NodeId;
  label: string;
  x: number;
  y: number;
  w: number;
  h: number;
  appears: number;
  kind: 'prd' | 'task' | 'review' | 'pr' | 'reviewer';
}

const task = (id: NodeId, label: string, x: number, y: number, appears: number): NodeDef => ({
  id, label, x, y, w: 150, h: 54, appears, kind: 'task',
});

export const NODES: readonly NodeDef[] = [
  { id: 'prd', label: 'PRD', x: 60, y: 323, w: 150, h: 54, appears: 4800, kind: 'prd' },
  task('schema', 'Schema', 300, 150, 5600),
  task('auth', 'Auth', 300, 323, 5750),
  task('emails', 'Emails', 300, 496, 5900),
  task('api', 'API', 540, 236, 6800),
  task('ui', 'UI', 540, 410, 6950),
  { id: 'review', label: 'Review', x: 780, y: 323, w: 150, h: 54, appears: 7600, kind: 'review' },
  { id: 'pr', label: 'Pull request', x: 1010, y: 323, w: 170, h: 64, appears: 8200, kind: 'pr' },
  { id: 'rsec', label: 'Security reviewer', x: 785, y: 140, w: 180, h: 60, appears: 23800, kind: 'reviewer' },
  { id: 'rsty', label: 'Style reviewer', x: 785, y: 530, w: 180, h: 60, appears: 24000, kind: 'reviewer' },
];
const NODE = Object.fromEntries(NODES.map((n) => [n.id, n])) as Record<NodeId, NodeDef>;

/** `[state, from]` in time order; the last one whose time has passed wins. Before the first: `idle`. */
const PLAN: Partial<Record<NodeId, readonly (readonly [NodeState, number])[]>> = {
  schema: [['running', 9800], ['done', 11400]],
  emails: [['running', 9800], ['done', 11900]],
  auth: [['running', 9800], ['needs', 13000], ['running', 17600], ['done', 18600]],
  api: [['waiting', 13000], ['running', 19200], ['done', 20800], ['fixing', 26400], ['done', 27700]],
  ui: [['waiting', 13000], ['running', 19200], ['fixing', 21300], ['running', 22300], ['done', 22700]],
  review: [['running', 23800], ['done', 29000]],
  pr: [['done', 30500]],
  rsec: [['scan', 24300], ['found', 26000], ['scan', 27700], ['ok', 28500]],
  rsty: [['scan', 24300], ['advice', 26600]],
};

export type EdgeId = 'e1' | 'e2' | 'e3' | 'e4' | 'e5' | 'e6' | 'e7' | 'e8' | 'e9' | 'e10';
export interface EdgeDef {
  id: EdgeId;
  from: NodeId;
  to: NodeId;
  drawn: number;
  d: string;
}

/** A horizontal S-curve from `a`'s right edge to `b`'s left edge. */
function curve(a: NodeDef, b: NodeDef): string {
  const x1 = a.x + a.w;
  const y1 = a.y + 27;
  const x2 = b.x;
  const y2 = b.y + (b.kind === 'pr' ? 32 : 27);
  if (y1 === y2) return `M${x1} ${y1} L${x2} ${y2}`;
  const mx = (x1 + x2) / 2;
  return `M${x1} ${y1} C${mx} ${y1} ${mx} ${y2} ${x2} ${y2}`;
}

const edge = (id: EdgeId, from: NodeId, to: NodeId, drawn: number): EdgeDef => ({
  id, from, to, drawn, d: curve(NODE[from], NODE[to]),
});

export const EDGES: readonly EdgeDef[] = [
  edge('e1', 'prd', 'schema', 5400),
  edge('e2', 'prd', 'auth', 5400),
  edge('e3', 'prd', 'emails', 5400),
  edge('e4', 'schema', 'api', 6600),
  edge('e5', 'auth', 'api', 6600),
  edge('e6', 'auth', 'ui', 6600),
  edge('e7', 'emails', 'ui', 6600),
  edge('e8', 'api', 'review', 7400),
  edge('e9', 'ui', 'review', 7400),
  edge('e10', 'review', 'pr', 8000),
];

/** The reviewers' scan beams (straight lines), and when each is lit. */
export type BeamId = 'link1' | 'link2' | 's1' | 's2' | 's3' | 'y1' | 'y2' | 'y3';
const SEC = { x: 875, y: 170 };
const STY = { x: 875, y: 560 };
const centre = (id: NodeId) => ({ x: NODE[id].x + NODE[id].w / 2, y: NODE[id].y + NODE[id].h / 2 });
const line = (a: { x: number; y: number }, b: { x: number; y: number }) => `M${a.x} ${a.y} L${b.x} ${b.y}`;
export const BEAMS: readonly { id: BeamId; d: string }[] = [
  { id: 'link1', d: 'M875 200 L855 323' },
  { id: 'link2', d: 'M875 530 L855 377' },
  { id: 's1', d: line(SEC, centre('api')) },
  { id: 's2', d: line(SEC, centre('auth')) },
  { id: 's3', d: line(SEC, centre('ui')) },
  { id: 'y1', d: line(STY, centre('ui')) },
  { id: 'y2', d: line(STY, centre('emails')) },
  { id: 'y3', d: line(STY, centre('api')) },
];

const between = (t: number, a: number, b: number) => t >= a && t < b;

export function chapterAt(t: number): number {
  let ch = 0;
  CHAPTERS.forEach((c, i) => {
    if (t >= c) ch = i;
  });
  return ch;
}

/** The last moment of chapter `i`: the walkthrough holds there once it gets that far. */
export function chapterEnd(i: number): number {
  return (i + 1 < CHAPTERS.length ? CHAPTERS[i + 1]! : END) - 1;
}

export function nodeState(id: NodeId, t: number): NodeState {
  if (t < NODE[id].appears) return 'hid';
  let s: NodeState = 'idle';
  for (const [st, at] of PLAN[id] ?? []) if (t >= at) s = st;
  return s;
}

/** True once `id` has finished, for its outgoing edges. The PRD counts as done when work starts. */
function sourceDone(id: NodeId, t: number): boolean {
  if (id === 'prd') return t >= 9600;
  // API went back to fixing during review, but its result had already flowed on.
  if (id === 'api') return t >= 20800;
  return nodeState(id, t) === 'done';
}

export function edgeState(id: EdgeId, t: number): { drawn: boolean; flowing: boolean; orb: boolean } {
  const e = EDGES.find((x) => x.id === id)!;
  const flowing = sourceDone(e.from, t);
  const orb = flowing && (nodeState(e.to, t) === 'running' || (e.to === 'pr' && between(t, 29000, 30600)));
  return { drawn: t >= e.drawn, flowing, orb };
}

/** `'red'` while the security finding is on screen, else lit or not. */
export function beamState(id: BeamId, t: number): 'off' | 'on' | 'red' {
  const secScan = between(t, 24300, 26000) || between(t, 27700, 28500);
  const styScan = between(t, 24300, 26600);
  switch (id) {
    case 'link1':
      return between(t, 23900, 29000) ? 'on' : 'off';
    case 'link2':
      return between(t, 24100, 29000) ? 'on' : 'off';
    case 's1':
      if (between(t, 26000, 27700)) return 'red';
      return secScan ? 'on' : 'off';
    case 's2':
    case 's3':
      return between(t, 24300, 26000) ? 'on' : 'off';
    default:
      return styScan ? 'on' : 'off';
  }
}

const GLYPHS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#$%';

/** A node's label: scrambled for its first 450 ms (deterministic), then the real word. */
export function nodeLabel(id: NodeId, t: number): string {
  const n = NODE[id];
  if (n.kind !== 'task') return n.label;
  const step = Math.floor((t - n.appears) / 45);
  if (step >= 10) return n.label;
  const keep = Math.floor((n.label.length * Math.max(0, step)) / 10);
  let out = '';
  for (let i = 0; i < n.label.length; i++)
    out += i < keep ? n.label[i] : GLYPHS[(i * 7 + Math.floor(t / 45) * 13) % GLYPHS.length];
  return out;
}

const TASK_SUB: Record<NodeState, string> = {
  hid: '', idle: 'queued', running: 'building…', done: 'done', waiting: 'waits on Auth', needs: 'needs you',
  fixing: 'fixing…', scan: '', found: '', advice: '', ok: '',
};
const REVIEWER_SUB: Partial<Record<NodeState, string>> = {
  idle: 'waiting', scan: 'reading the diff…', found: '1 blocking finding', advice: '2 suggestions', ok: 'approved',
};

/** The small line under a node's label. */
export function nodeSub(id: NodeId, t: number): string {
  const s = nodeState(id, t);
  switch (id) {
    case 'prd':
      return 'export.md';
    case 'review':
      if (s === 'running') return t >= 27700 ? 're-reviewing…' : '2 reviewers…';
      return s === 'done' ? 'approved' : 'after API, UI';
    case 'pr':
      return s === 'done' ? 'ready · demo inside' : 'waiting';
    case 'rsec':
      if (s === 'scan' && t >= 27700) return 're-reviewing fix…';
      return REVIEWER_SUB[s] ?? '';
    case 'rsty':
      return REVIEWER_SUB[s] ?? '';
    case 'api':
      return s === 'fixing' ? 'fixing finding…' : TASK_SUB[s];
    case 'ui':
      return s === 'fixing' ? 'fixing lint…' : TASK_SUB[s];
    default:
      return TASK_SUB[s];
  }
}

export const COMMAND = 'Build docs/prd/export.md with gx Cloud.';

export type ChipId = 'at' | 'ay' | 'al' | 'ut' | 'uy' | 'ul' | 'fixer' | 'fresh1' | 'fresh2';
export interface ChipView {
  on: boolean;
  tone: 'ok' | 'bad' | 'fixer' | 'fresh';
  text: string;
}

/** Everything the stage shows at `t` that is not driven per frame. Plain data, so it can be compared. */
export interface StageView {
  nodes: Record<NodeId, { state: NodeState; label: string; sub: string; dim: boolean }>;
  edges: Record<EdgeId, { drawn: boolean; flowing: boolean; orb: boolean }>;
  beams: Record<BeamId, 'off' | 'on' | 'red'>;
  chips: Record<ChipId, ChipView>;
  chapter: number;
  sandbox: boolean;
  typed: string;
  started: boolean;
  terminalAway: boolean;
  question: { on: boolean; picked: boolean; answered: boolean };
  findings: { on: boolean; blocking: boolean; fixed: boolean; advice: boolean };
  prCard: boolean;
  shake: boolean;
  flash: boolean;
  burst: boolean;
  worldOn: boolean;
}

/** Which nodes stay sharp while the camera is on a part of the graph. */
const FOCUS: Partial<Record<number, readonly NodeId[]>> = {
  3: ['auth', 'api', 'ui'],
  5: ['api', 'ui', 'review', 'rsec', 'rsty', 'auth'],
};

export function stageView(t: number): StageView {
  const chapter = chapterAt(t);
  const focus = FOCUS[chapter];
  const nodes = {} as StageView['nodes'];
  for (const n of NODES) {
    // The close-up on the pull request leaves the reviewers half in shot: they're back when it pulls out.
    const away = n.kind === 'reviewer' && between(t, CHAPTERS[6], OUT_AT);
    const state = away ? 'hid' : nodeState(n.id, t);
    nodes[n.id] = {
      state,
      label: nodeLabel(n.id, t),
      sub: nodeSub(n.id, t),
      dim: !!focus && !focus.includes(n.id) && state !== 'hid',
    };
  }
  const edges = {} as StageView['edges'];
  for (const e of EDGES) edges[e.id] = edgeState(e.id, t);
  const beams = {} as StageView['beams'];
  for (const b of BEAMS) beams[b.id] = beamState(b.id, t);

  const checks = between(t, 19000, 23500);
  const uiFail = between(t, 21300, 22300);
  const chip = (on: boolean, tone: ChipView['tone'], text: string): ChipView => ({ on, tone, text });
  const chips: StageView['chips'] = {
    at: chip(checks && t >= 20000, 'ok', 'tests ✓'),
    ay: chip(checks && t >= 20200, 'ok', 'types ✓'),
    al: chip(checks && t >= 20400, 'ok', 'lint ✓'),
    ut: chip(checks && t >= 20900, 'ok', 'tests ✓'),
    uy: chip(checks && t >= 21100, 'ok', 'types ✓'),
    ul: chip(checks && t >= 21300, uiFail ? 'bad' : 'ok', uiFail ? 'lint ✗' : 'lint ✓'),
    fixer: chip(between(t, 21500, 22400), 'fixer', 'fixer agent on it'),
    fresh1: chip(between(t, 24000, 29000), 'fresh', 'fresh context'),
    fresh2: chip(between(t, 24200, 29000), 'fresh', 'fresh context'),
  };

  const typedN = Math.max(0, Math.min(COMMAND.length, Math.floor((t - 600) / 55)));
  return {
    nodes,
    edges,
    beams,
    chips,
    chapter,
    sandbox: between(t, 9200, 23500),
    typed: COMMAND.slice(0, typedN),
    started: t >= 3300,
    terminalAway: t >= 4500,
    question: { on: between(t, 14900, CHAPTERS[4]), picked: t >= 16700, answered: t >= 16900 },
    findings: { on: between(t, 26000, CHAPTERS[6]), blocking: t >= 26100, advice: t >= 26700, fixed: t >= 27800 },
    prCard: t >= 31100,
    shake: between(t, 13000, 13700) || between(t, 26000, 26500),
    flash: between(t, 30500, 31900),
    burst: between(t, 30500, 35500),
    worldOn: t >= 4400,
  };
}

// ── Camera ────────────────────────────────────────────────────────────────

/** `[fx, fy, scale, rotateX, rotateZ, sx, sy]`: put world point (fx, fy) at canvas point (sx, sy). */
export type Pose = readonly [number, number, number, number, number, number, number];

export const POSES: readonly Pose[] = [
  [620, 350, 0.62, 0, 0, 856, 380],
  [620, 350, 0.62, 0, 0, 856, 380],
  [494, 350, 0.78, 46, -10, 820, 360],
  [375, 350, 1.25, 16, 0, 640, 380],
  [615, 350, 0.96, 30, 6, 846, 380],
  [800, 350, 0.9, 20, -4, 716, 380],
  [1095, 350, 1.2, 0, 0, 586, 380],
];
export const POSE_OUT: Pose = [650, 350, 0.62, 52, -14, 845, 380];
export const OUT_AT = 34400;
const MOVE_MS = 2400;
const OUT_MS = 3000;

/** Quintic smoothstep: zero speed and acceleration at both ends. */
export const ease = (x: number) => x * x * x * (x * (x * 6 - 15) + 10);
const clamp01 = (x: number) => Math.min(1, Math.max(0, x));
const mix = <T extends readonly number[]>(a: T, b: T, k: number): number[] => a.map((v, i) => v + (b[i]! - v) * k);

/** Each chapter glides from the previous chapter's value to its own over MOVE_MS, then holds. */
function keyed<T extends readonly number[]>(list: readonly T[], t: number, out?: T): number[] {
  const ch = chapterAt(t);
  if (out && t >= OUT_AT) return mix(list[list.length - 1]!, out, ease(clamp01((t - OUT_AT) / OUT_MS)));
  const from = list[Math.max(0, ch - 1)]!;
  return mix(from, list[ch]!, ease(clamp01((t - CHAPTERS[ch]!) / MOVE_MS)));
}

export function poseAt(t: number): number[] {
  return keyed(POSES, t, POSE_OUT);
}

export function poseTransform(p: readonly number[]): string {
  const [fx, fy, s, rx, rz, sx, sy] = p as Pose;
  const tx = sx - CANVAS_W / 2 - (fx - WORLD_W / 2) * s;
  const ty = sy - CANVAS_H / 2 - (fy - WORLD_H / 2) * s;
  return `translate3d(${tx.toFixed(2)}px, ${ty.toFixed(2)}px, 0) scale(${s.toFixed(4)}) rotateX(${rx.toFixed(3)}deg) rotateZ(${rz.toFixed(3)}deg)`;
}

/** The world's CSS transform at `t`. */
export function camera(t: number): string {
  return poseTransform(poseAt(t));
}

/** How many timeline ms play in one real ms, per chapter. The first is only typing, so it goes faster. */
export const SPEEDS = [2.4, 1.8, 1.8, 1.8, 1.8, 1.8, 1.8] as const;

/**
 * How long, in real ms, chapter `i` holds on its last frame before the next one starts. Long enough
 * to take in the card's title; Pause is there to read the rest. The last chapter holds for good.
 */
export const HOLDS = [1400, 600, 1200, 2400, 800, 1600, 0] as const;

/** How far chapter `i` is at `t` after holding for `held` ms, 0–1, for the rail's progress bars. */
export function chapterProgress(i: number, t: number, held = 0): number {
  const start = CHAPTERS[i]!;
  if (t > chapterEnd(i)) return 1;
  const speed = SPEEDS[i]!;
  return clamp01(((t - start) / speed + held) / ((chapterEnd(i) + 1 - start) / speed + HOLDS[i]!));
}

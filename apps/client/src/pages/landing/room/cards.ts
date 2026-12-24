// The run in the landing page's dark room, as plain numbers: which task cards there are, where they
// hang in each scene, what waits for what, and how a click runs through them. No DOM.
import { dice, type Vec } from '../launch/graph';

/** The camera is this far in front of the middle; there, half the screen's height is `HALF`. */
export const CAMERA = 10;
export const HALF = 5;
/** How fast a run travels along the lines, in space per second. */
export const SPEED = 8;

/** Where a card hangs on the screen, from -1 to 1 on both axes, and how far in front of the middle. */
type Place = readonly [x: number, y: number, z: number];
export interface Card {
  title: string;
  wide: Place;
  /** Phones show fewer cards, all above the title. */
  tall?: Place;
}

/** In the order a run gets to them: the PRD first, the pull request last. */
export const CARDS: readonly Card[] = [
  { title: 'Your PRD', wide: [-0.74, 0.6, 1.2], tall: [-0.5, 0.74, 0] },
  { title: 'Schema', wide: [-0.36, 0.78, -2.5], tall: [0.1, 0.84, -3] },
  { title: 'Auth', wide: [-0.36, 0.4, 0.2], tall: [-0.05, 0.56, 0.5] },
  { title: 'Emails', wide: [-0.6, 0.26, -5], tall: [-0.62, 0.42, -4] },
  { title: 'Audit log', wide: [-0.02, 0.85, -5] },
  { title: 'Export API', wide: [0.05, 0.6, -0.5], tall: [0.55, 0.68, -1] },
  {
    title: 'Export button',
    wide: [0.12, 0.22, 0.8],
    tall: [-0.22, 0.33, -0.4],
  },
  { title: 'Rate limits', wide: [0.02, -0.18, -6] },
  { title: 'Permissions', wide: [0.29, -0.58, -2.2] },
  { title: 'CSV writer', wide: [0.42, 0.8, -2] },
  { title: 'Docs', wide: [0.43, 0.46, -3.2], tall: [0.74, 0.52, -3] },
  { title: 'Webhooks', wide: [0.5, 0.1, -1] },
  { title: 'Email queue', wide: [0.62, -0.28, -3.5] },
  { title: 'Dark mode', wide: [0.46, -0.88, 0.4] },
  { title: 'Usage chart', wide: [0.72, 0.86, -4.5] },
  { title: 'Health check', wide: [0.8, -0.66, 3] },
  { title: 'Pull request', wide: [0.82, 0.38, 1.6], tall: [0.52, 0.29, 0.4] },
];
export const PRD = 0;
export const PR = CARDS.length - 1;

/** What waits for what, by place in `CARDS`. */
export const LINKS: readonly (readonly [number, number])[] = [
  [0, 1],
  [0, 2],
  [0, 3],
  [1, 4],
  [1, 5],
  [2, 5],
  [2, 6],
  [3, 7],
  [3, 8],
  [4, 9],
  [5, 9],
  [5, 10],
  [6, 10],
  [6, 11],
  [7, 11],
  [7, 12],
  [8, 12],
  [8, 13],
  [9, 14],
  [9, 16],
  [10, 16],
  [11, 16],
  [12, 15],
  [13, 15],
  [14, 16],
  [15, 16],
  [12, 16],
];

export interface Run {
  /** The places in `CARDS` of the cards this screen shows. */
  cards: number[];
  /** Where each of `CARDS` is. The ones that aren't shown are nowhere. */
  at: (Vec | null)[];
  links: {
    from: number;
    to: number;
    curve: [Vec, Vec, Vec, Vec];
    long: number;
  }[];
}

/** The point `z` in front of the middle that the camera sees at (x, y) on the screen. */
export function behind(x: number, y: number, z: number, aspect: number): Vec {
  const half = (HALF * (CAMERA - z)) / CAMERA;
  return [x * half * aspect, y * half, z];
}

/** An S-curve from one card's side to the next one's, like the graph in the app. */
export function sCurve(a: Vec, b: Vec): [Vec, Vec, Vec, Vec] {
  const far = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  const reach = Math.max((b[0] - a[0]) * 0.5, Math.min(1.4, far * 0.3));
  return [a, [a[0] + reach, a[1], a[2]], [b[0] - reach, b[1], b[2]], b];
}

/** Hangs the cards for a screen of this shape. */
export function hang(aspect: number): Run {
  const tall = aspect < 1;
  const at = CARDS.map((c) => {
    const place = tall ? c.tall : c.wide;
    return place ? behind(...place, aspect) : null;
  });
  const cards = CARDS.flatMap((_, i) => (at[i] ? [i] : []));
  const links = LINKS.flatMap(([from, to]) => {
    const [a, b] = [at[from], at[to]];
    if (!a || !b) return [];
    const curve = sCurve(a, b);
    return [
      {
        from,
        to,
        curve,
        long: Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]),
      },
    ];
  });
  return { cards, at, links };
}

/** When a run that starts at card `from` reaches each card, in seconds; Infinity where it can't. */
export function arrivals(run: Run, from: number): number[] {
  const when = CARDS.map(() => Infinity);
  when[from] = 0;
  const open = new Set(run.cards);
  while (open.size > 0) {
    const next = [...open].reduce((a, b) => (when[b]! < when[a]! ? b : a));
    open.delete(next);
    // Both ways: a click anywhere lights the whole run.
    for (const { from: a, to: b, long } of run.links) {
      const other = a === next ? b : b === next ? a : null;
      if (other !== null)
        when[other] = Math.min(when[other]!, when[next]! + long / SPEED);
    }
  }
  return when;
}

/**
 * A build of the whole run from the PRD, as the engine does it: a card is written once the light
 * from the last card it waits for has reached it, which takes `writes` seconds, and only then does
 * light leave it. Seconds from the start; Infinity for cards this screen doesn't show.
 */
export function build(
  run: Run,
  writes: number,
): { starts: number[]; done: number[] } {
  const starts = CARDS.map(() => Infinity);
  const done = CARDS.map(() => Infinity);
  // `LINKS` only lead to later cards, so in order every card comes after the ones it waits for.
  for (const i of run.cards) {
    const waits = run.links.filter((l) => l.to === i);
    starts[i] =
      i === PRD || waits.length === 0
        ? 0
        : Math.max(...waits.map((l) => done[l.from]! + l.long / SPEED));
    done[i] = starts[i]! + (i === PRD ? 0.35 : writes);
  }
  return { starts, done };
}

export type Status = 'waiting' | 'writing' | 'merged';
const WRITES = 0.9;
const RESTS = 3.6;
/** What a card is doing this many seconds after a run reached it. */
export function statusAt(age: number): Status {
  if (age < 0 || age >= RESTS) return 'waiting';
  return age < WRITES ? 'writing' : 'merged';
}

const roll = dice(5);
/** Each card drifts a little in its own time. */
export const DRIFT = CARDS.map(() => ({
  pace: 0.35 + roll() * 0.3,
  start: roll() * 6.3,
}));

/** How deep each card is in the run: the longest way to it from the PRD, in links. */
export const DEPTH = (() => {
  const depth = CARDS.map((_, i): number => (i === PRD ? 0 : -1));
  for (let pass = 0; pass < CARDS.length; pass++)
    for (const [from, to] of LINKS)
      if (depth[from]! >= 0) depth[to] = Math.max(depth[to]!, depth[from]! + 1);
  return depth;
})();

/**
 * Where the page is between its scenes: 0 at the first scene's middle, 1 at the second's, and so
 * on. `middles` are the scenes' middles in viewport y, `at` the middle of the viewport. Each scene
 * holds for a while around its middle, and the room moves on the way to the next.
 */
export function scenePosition(middles: readonly number[], at: number): number {
  if (middles.length === 0 || at <= middles[0]!) return 0;
  for (let i = 1; i < middles.length; i++) {
    const a = middles[i - 1]!;
    const b = middles[i]!;
    if (at < b) {
      const f = Math.min(1, Math.max(0, ((at - a) / (b - a) - 0.12) / 0.76));
      return i - 1 + f * f * (3 - 2 * f);
    }
  }
  return middles.length - 1;
}

/** The page's scenes, in order. */
export const SCENES = ['hero', 'problem', 'how', 'oss', 'end'] as const;
export type Scene = (typeof SCENES)[number];
/** How much of the lines each scene shows, how broken they are, and how bright the room is. */
export const MOOD: Record<
  Scene,
  { lines: number; cut: number; power: number }
> = {
  hero: { lines: 1, cut: 0, power: 1 },
  problem: { lines: 0.8, cut: 1, power: 0.55 },
  how: { lines: 0, cut: 0, power: 0.5 },
  oss: { lines: 1, cut: 0, power: 0.8 },
  end: { lines: 0, cut: 0, power: 1.1 },
};

/** Where a card is in a scene, and how. */
export interface Pose {
  at: Vec;
  /** Space per pixel of the app's card. */
  scale: number;
  /** Turned about the way the camera looks, in radians. */
  tumble: number;
  /** How much the scene lets it show, about 0 to 1; under 0.3 it fades away. */
  light: number;
}
/** A rectangle on the screen: its middle and half its size, from -1 to 1. */
export interface Box {
  x: number;
  y: number;
  w: number;
  h: number;
}

const jolt = dice(23);
/** Each card's own way of falling out of line, from -0.5 to 0.5. */
const LOOSE = CARDS.map(
  () => [jolt() - 0.5, jolt() - 0.5, jolt() - 0.5] as const,
);

/**
 * Card `i` in `scene`, on a screen of this shape, or null where this screen doesn't show it. `box`
 * is what the scene hangs around: the open source scene's package.json card, or the last heading.
 */
export function pose(
  scene: Scene,
  i: number,
  aspect: number,
  run: Run,
  box: Box | null,
): Pose | null {
  const tall = aspect < 1;
  const place = tall ? CARDS[i]!.tall : CARDS[i]!.wide;
  if (!place) return null;
  const [x, y, z] = place;
  const [j0, j1, j2] = LOOSE[i]!;
  const scale = tall ? 0.0064 : 0.0094;
  const at = (sx: number, sy: number, sz: number) => behind(sx, sy, sz, aspect);
  switch (scene) {
    case 'hero':
      return { at: at(x, y, z), scale, tumble: 0, light: 1 };
    case 'problem':
      // Out of line, turned, and out of the words' way.
      return tall
        ? {
            at: at(
              x * 1.05 + j0 * 0.3,
              y * 0.5 + 0.45 + j1 * 0.2,
              z - 2 + j2 * 4,
            ),
            scale,
            tumble: j0 * 1.1,
            light: 0.4,
          }
        : {
            at: at(
              0.74 + x * 0.25 + j0 * 0.25,
              y * 0.85 + j1 * 0.4 - 0.05,
              z - 1.5 + j2 * 4,
            ),
            scale,
            tumble: j0 * 1.1,
            light: 0.6,
          };
    case 'how':
      // Gone far back into the dark: the walkthrough draws its own graph, and two would confuse.
      return {
        at: at(x * 1.2, y * 1.1 - 0.05, z - 9),
        scale,
        tumble: 0,
        light: 0,
      };
    case 'oss': {
      // The neat graph the engine runs: one column per step, around the package.json card.
      const b =
        box ??
        (tall
          ? { x: 0, y: -0.2, w: 0.6, h: 0.2 }
          : { x: 0.45, y: 0, w: 0.25, h: 0.2 });
      const last = Math.max(...run.cards.map((k) => DEPTH[k]!));
      const column = run.cards.filter((k) => DEPTH[k] === DEPTH[i]);
      const row = column.indexOf(i);
      const width = Math.max(b.w * 2.6, tall ? 1.5 : 0.75);
      const height = Math.max(b.h * 3.4, 0.8);
      return {
        at: at(
          b.x + (DEPTH[i]! / Math.max(1, last) - 0.5) * width,
          b.y + ((row + 0.5) / column.length - 0.5) * height,
          -2.5,
        ),
        scale: scale * 0.8,
        tumble: 0,
        light: 0.9,
      };
    }
    case 'end': {
      // Everything runs into one pull request.
      // On a phone it hangs just above the last heading (`box`), and scrolls with it.
      // On a wide screen it hangs to the right of that heading, clear of its words.
      const pr = tall
        ? [0, box ? Math.min(1.4, box.y + box.h + 0.32) : 0.6]
        : [box ? Math.max(0.56, Math.min(0.66, box.x + box.w + 0.34)) : 0.66, 0.4];
      if (i === PR)
        return {
          at: at(pr[0]!, pr[1]!, 2.4),
          scale: scale * (tall ? 1.6 : 1.45),
          tumble: 0,
          light: 1.2,
        };
      const turn = (i / CARDS.length) * Math.PI * 2 + j0;
      return {
        at: at(
          pr[0]! + Math.cos(turn) * (tall ? 0.75 : 0.5),
          pr[1]! + Math.sin(turn) * (tall ? 0.35 : 0.6),
          -7 - (j2 + 0.5) * 7,
        ),
        scale,
        tumble: 0,
        light: 0.35,
      };
    }
  }
}

/** The way from one pose to the next, `k` of the way along. */
export function between(a: Pose, b: Pose, k: number): Pose {
  // Exactly `a` at 0 and `b` at 1.
  const mix = (p: number, q: number) => p * (1 - k) + q * k;
  return {
    at: a.at.map((v, n) => mix(v, b.at[n]!)) as Vec,
    scale: mix(a.scale, b.scale),
    tumble: mix(a.tumble, b.tumble),
    light: mix(a.light, b.light),
  };
}

/** What a card's second line can say. */
export const NOTES = [
  'waiting',
  'writing',
  'merged',
  'ready to build',
  'ready for review',
  'stuck',
  'conflict',
  'retrying',
  'failed',
] as const;
/** What the cards say when the run falls apart. */
export const STUCK = ['stuck', 'conflict', 'retrying', 'failed'] as const;

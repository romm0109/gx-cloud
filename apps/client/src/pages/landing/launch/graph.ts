// The graphs behind the launch, as plain numbers: what goes off where and when, and the trails of
// fire between. Times are seconds from the click.

export type Vec = [number, number, number];
export interface Spot {
  at: Vec;
  /** When it goes off. */
  when: number;
  /** How far its blast reaches. */
  reach: number;
  /** The task it stands for, drawn as the app draws it. The clicked button has none. */
  title?: string;
  /** How big its card is: space per pixel of the app's card. */
  scale: number;
}
export interface Trail {
  /** A bezier curve from one spot to the next. */
  curve: [Vec, Vec, Vec, Vec];
  leaves: number;
  arrives: number;
  /** On its way back into one: slow to start, then faster and faster. */
  home: boolean;
}

/** One way of playing the launch: what is in it, and the camera on it. */
export interface Film {
  spots: Spot[];
  trails: Trail[];
  /** When the last spot goes off, and the film starts to open onto the next page. */
  meet: number;
  /** How long that takes. */
  clear: number;
  /** When the lines that nothing has burnt along yet start to show. */
  lines: number;
  look(t: number, width: number, height: number, at: [number, number]): Look;
  /** Where a spot's card is at `t`: its middle, and the ways its right and top side point. */
  card(i: number, t: number, look: Look): { at: Vec; right: Vec; up: Vec };
}
export interface Look {
  view: Float32Array;
  eye: Vec;
  /** The screen's right and up, in space. */
  right: Vec;
  up: Vec;
  /** Turns the smoke. */
  roll: number;
  /** How far the camera has come. */
  ahead: number;
}

/** The button goes off. */
export const BANG = 0.36;

/** The same scattered numbers on every visit. */
export function dice(seed: number) {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function along([a, b, c, d]: Trail['curve'], s: number): Vec {
  const r = 1 - s;
  const at = (i: 0 | 1 | 2) =>
    r * r * r * a[i] +
    3 * r * r * s * b[i] +
    3 * r * s * s * c[i] +
    s * s * s * d[i];
  return [at(0), at(1), at(2)];
}

/** How much of a trail has burnt at `t`, from 0 to 1. */
export function burnt(trail: Trail, t: number): number {
  const p = Math.min(
    1,
    Math.max(0, (t - trail.leaves) / (trail.arrives - trail.leaves)),
  );
  return trail.home ? p ** 2.1 : 1 - (1 - p) ** 1.5;
}
/** When a trail's fire passes `s`. */
export function passes(trail: Trail, s: number): number {
  const p = trail.home ? s ** (1 / 2.1) : 1 - (1 - s) ** (1 / 1.5);
  return trail.leaves + p * (trail.arrives - trail.leaves);
}

/** A value that moves smoothly through rows of [seconds, ...values], and never past them. */
export function ride(path: number[][], t: number): number[] {
  let i = 0;
  while (i < path.length - 2 && t > path[i + 1]![0]!) i++;
  const [a, b] = [path[i]!, path[i + 1]!];
  const [z, c] = [path[i - 1] ?? a, path[i + 2] ?? b];
  const span = b[0]! - a[0]!;
  const p = Math.min(1, Math.max(0, (t - a[0]!) / span));
  const slope = (x: number[], y: number[], k: number) =>
    (y[k]! - x[k]!) / (y[0]! - x[0]! || 1);
  const soft = (l: number, r: number) =>
    l * r <= 0 ? 0 : (2 * l * r) / (l + r);
  const [p2, p3] = [p * p, p * p * p];
  return a.map((v, k) => {
    const m = soft(slope(z, a, k), slope(a, b, k)) * span;
    const n = soft(slope(a, b, k), slope(b, c, k)) * span;
    return (
      v * (2 * p3 - 3 * p2 + 1) +
      m * (p3 - 2 * p2 + p) +
      b[k]! * (3 * p2 - 2 * p3) +
      n * (p3 - p2)
    );
  });
}

/** How hard the blasts shake the camera now. `near` is how close each one is, up to 1. */
export function jolt(
  spots: Spot[],
  t: number,
  near: (s: Spot) => number,
): number {
  return spots.reduce(
    (sum, s) =>
      t < s.when
        ? sum
        : sum + Math.exp(-(t - s.when) * 8) * Math.min(1, near(s)),
    0,
  );
}

/** A point at an angle around the way ahead, `r` from the middle. */
export const polar = (angle: number, r: number, z: number): Vec => [
  Math.cos(angle) * r,
  Math.sin(angle) * r,
  z,
];

interface Pose {
  t: number;
  z: number;
  dx: number;
  dy: number;
  lean: number;
  lens: number;
  shake: number;
  /** The clicked button, where it all has to start. */
  at: [number, number];
}
/** The view of a camera flying along -z. */
export function fly(
  { t, z, dx, dy, lean, lens, shake, at }: Pose,
  width: number,
  height: number,
): Look {
  const eye: Vec = [
    dx + shake * Math.sin(t * 91),
    dy + shake * Math.cos(t * 77),
    z,
  ];
  const turn = lean + shake * 0.12 * Math.sin(t * 63);
  const [c, s] = [Math.cos(turn), Math.sin(turn)];
  const right: Vec = [c, s, 0];
  const up: Vec = [-s, c, 0];
  // Narrow screens see less to the sides, so their lens is a little wider.
  const ly =
    Math.tan((lens * Math.PI) / 360) *
    Math.max(1, Math.min(1.35, 0.95 / (width / height)));
  const lx = (ly * width) / height;
  // The lens starts shifted, so it all begins exactly at the clicked button.
  const ease = Math.min(1, Math.max(0, (t - BANG) / 0.75));
  const hold = 1 - ease * ease * (3 - 2 * ease);
  const row = (x: number, y: number, d: number) => [
    x / lx + at[0] * hold * d,
    y / ly + at[1] * hold * d,
    0,
    d,
  ];
  const rx = -(right[0] * eye[0] + right[1] * eye[1]);
  const ry = -(up[0] * eye[0] + up[1] * eye[1]);
  const view = new Float32Array([
    ...row(right[0], up[0], 0),
    ...row(right[1], up[1], 0),
    ...row(0, 0, -1),
    ...row(rx, ry, z),
  ]);
  return { view, eye, right, up, roll: turn, ahead: z };
}

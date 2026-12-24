// Draws one frame of the hero's room. `Room.tsx` owns the clock, the lamp and what the cards do.
import {
  createLight,
  createProgram,
  printWords,
  type Light,
} from '../launch/gl';
import type { Look, Vec } from '../launch/graph';
import { QUAD } from '../launch/shaders';
import { CARDS, NOTES, SPEED, type Run } from './cards';
import {
  AIR,
  CODE_F,
  CODE_V,
  DEVELOP,
  GLASS_F,
  GLASS_V,
  LINE_F,
  LINE_V,
} from './shaders';

const STEPS = 40;
/** A title's place in the picture of titles, at three times the app's size. */
const CELL = [540, 84] as const;

export interface Pane {
  at: Vec;
  right: Vec;
  up: Vec;
  /** Space per pixel of the app's card. */
  scale: number;
  /** Its place in `CARDS`, or null for the one the visitor types. */
  title: number | null;
  note: number;
  tint: Vec;
  /** How much of its own light it has, how freshly a run has hit it, and how much of it shows: 0 to 1. */
  on: number;
  hit: number;
  show: number;
  /** Out of focus, in pixels of the app's card. */
  blur: number;
  /** How much the scene lets it show. */
  dim: number;
  lamp: Vec;
  /** How much of the pane of code under it shows, 0 to 1, and for how many seconds it was written. */
  code: number;
  typed: number;
}
export interface Shot {
  t: number;
  look: Look;
  run: Run;
  /** Where the lamp is on the screen, from -1 to 1 on both axes. */
  lamp: [number, number];
  power: number;
  /** For each run on its way: when it passed each card, in seconds ago. */
  ages: number[][];
  /** For each of those runs: its light only leaves a card, towards the ones that wait for it. */
  forward: boolean[];
  lines: number;
  /** How broken the lines are. */
  cut: number;
  panes: Pane[];
  /** Where the page's words are, from 0 to 1: left, bottom, right, top. */
  quiet: [number, number, number, number];
  hush: number;
  flash: number;
  /** Lines of light streaming from cards into one, and how much each shows. */
  streams: { curve: [Vec, Vec, Vec, Vec]; show: number }[];
}
export interface Stage {
  draw(shot: Shot): void;
  resize(): void;
  /** Prints the visitor's own card. */
  write(text: string): void;
  drop(): void;
}

export function createStage(canvas: HTMLCanvasElement): Stage | null {
  const gl = canvas.getContext('webgl2', {
    alpha: false,
    antialias: false,
    depth: false,
    powerPreference: 'high-performance',
  });
  if (!gl) return null;
  const air = createProgram(gl, QUAD, AIR);
  const line = createProgram(gl, LINE_V, LINE_F);
  const glass = createProgram(gl, GLASS_V, GLASS_F);
  const develop = createProgram(gl, QUAD, DEVELOP);
  const code = createProgram(gl, CODE_V, CODE_F);
  if (!air || !line || !glass || !develop || !code) return null;
  let light: Light | null = createLight(gl, canvas.width, canvas.height);
  if (!light) return null;

  const ribbon = gl.createVertexArray();
  gl.bindVertexArray(ribbon);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  const strip = Array.from({ length: STEPS + 1 }, (_, i) => [
    i / STEPS,
    -1,
    i / STEPS,
    1,
  ]).flat();
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(strip), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const empty = gl.createVertexArray();

  const fonts = getComputedStyle(document.documentElement);
  const ui = `500 51px ${fonts.getPropertyValue('--font-ui') || 'sans-serif'}`;
  const mono = `400 39px ${fonts.getPropertyValue('--font-code') || 'monospace'}`;
  const words = printWords(
    gl,
    CELL[0],
    CELL[1] * CARDS.length,
    CARDS.map((c, i) => [c.title, 2, (i + 0.5) * CELL[1]]),
    ui,
  );
  const notes = printWords(
    gl,
    CELL[0],
    60 * NOTES.length,
    NOTES.map((text, i) => [text, 2, i * 60 + 30]),
    mono,
  );
  let own: WebGLTexture | null = null;

  const at3 = (ages: number[][], card: number, skip?: boolean[]): Vec =>
    [0, 1, 2].map((i) => (skip?.[i] ? -1 : (ages[i]?.[card] ?? -1))) as Vec;

  return {
    draw({
      t,
      look,
      run,
      lamp,
      power,
      ages,
      forward,
      lines,
      cut,
      panes,
      streams,
      ...rest
    }) {
      if (!light) return;
      const { picture, glow } = light;
      const { w: W, h: H } = picture;
      const lampX = (lamp[0] * W) / H;

      gl.bindFramebuffer(gl.FRAMEBUFFER, picture.fb);
      gl.viewport(0, 0, W, H);
      gl.disable(gl.BLEND);
      gl.bindVertexArray(empty);
      gl.useProgram(air.p);
      gl.uniform2f(air.u('res'), W, H);
      gl.uniform2f(air.u('lamp'), lampX, lamp[1]);
      gl.uniform1f(air.u('t'), t);
      gl.uniform1f(air.u('power'), power);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.enable(gl.BLEND);
      gl.blendFunc(gl.ONE, gl.ONE);
      gl.useProgram(line.p);
      gl.bindVertexArray(ribbon);
      gl.uniformMatrix4fv(line.u('view'), false, look.view);
      gl.uniform2f(line.u('lamp'), lampX, lamp[1]);
      gl.uniform1f(line.u('ratio'), W / H);
      gl.uniform1f(line.u('speed'), SPEED);
      gl.uniform1f(line.u('t'), t);
      gl.uniform1f(line.u('power'), power);
      gl.uniform1f(line.u('show'), lines);
      gl.uniform1f(line.u('reach'), 1.01);
      gl.uniform1f(line.u('live'), 0);
      gl.uniform1f(line.u('cut'), cut);
      for (const { from, to, curve, long } of run.links) {
        (['a', 'b', 'c', 'd'] as const).forEach((name, i) =>
          gl.uniform3fv(line.u(name), curve[i]!),
        );
        gl.uniform3fv(line.u('from'), at3(ages, from));
        gl.uniform3fv(line.u('to'), at3(ages, to, forward));
        gl.uniform1f(line.u('size'), long);
        gl.uniform1f(line.u('seed'), from * 7 + to);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, strip.length / 2);
      }
      gl.uniform1f(line.u('live'), 1);
      gl.uniform1f(line.u('cut'), 0);
      for (const stream of streams) {
        const { curve } = stream;
        (['a', 'b', 'c', 'd'] as const).forEach((name, i) =>
          gl.uniform3fv(line.u(name), curve[i]!),
        );
        const [a, d] = [curve[0], curve[3]];
        gl.uniform1f(
          line.u('size'),
          Math.hypot(d[0] - a[0], d[1] - a[1], d[2] - a[2]),
        );
        gl.uniform3f(line.u('from'), -1, -1, -1);
        gl.uniform3f(line.u('to'), -1, -1, -1);
        gl.uniform1f(line.u('show'), stream.show);
        gl.uniform1f(line.u('reach'), 1.01);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, strip.length / 2);
      }

      gl.bindVertexArray(empty);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.useProgram(glass.p);
      gl.uniformMatrix4fv(glass.u('view'), false, look.view);
      gl.uniform3fv(glass.u('eye'), look.eye);
      gl.uniform1f(glass.u('power'), power);
      gl.uniform1i(glass.u('words'), 0);
      gl.uniform1i(glass.u('notes'), 1);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, notes);
      gl.activeTexture(gl.TEXTURE0);
      const sorted = [...panes].sort((a, b) => a.at[2] - b.at[2]);
      for (const pane of sorted) {
        if (pane.show <= 0 || (pane.title === null && !own)) continue;
        gl.bindTexture(gl.TEXTURE_2D, pane.title === null ? own : words);
        if (pane.title === null) gl.uniform4f(glass.u('cell'), 0, 0, 1, 1);
        else
          gl.uniform4f(
            glass.u('cell'),
            0,
            pane.title / CARDS.length,
            1,
            1 / CARDS.length,
          );
        for (const name of ['at', 'right', 'up', 'tint', 'lamp'] as const)
          gl.uniform3fv(glass.u(name), pane[name]);
        for (const name of [
          'scale',
          'note',
          'on',
          'hit',
          'show',
          'blur',
          'dim',
        ] as const)
          gl.uniform1f(glass.u(name), pane[name]);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }

      // The code the agents are writing, under their cards.
      gl.useProgram(code.p);
      gl.uniformMatrix4fv(code.u('view'), false, look.view);
      for (const pane of sorted) {
        if (pane.code < 0.01 || pane.show <= 0) continue;
        for (const name of ['at', 'right', 'up', 'tint'] as const)
          gl.uniform3fv(code.u(name), pane[name]);
        for (const name of [
          'scale',
          'show',
          'blur',
          'dim',
          'code',
          'typed',
        ] as const)
          gl.uniform1f(code.u(name), pane[name]);
        gl.uniform1f(code.u('seed'), (pane.title ?? 0) * 7.3);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }

      light.bloom();
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      gl.bindVertexArray(empty);
      gl.useProgram(develop.p);
      gl.uniform2f(develop.u('res'), W, H);
      gl.uniform1f(develop.u('t'), t);
      gl.uniform4fv(develop.u('quiet'), rest.quiet);
      gl.uniform1f(develop.u('hush'), rest.hush);
      gl.uniform1f(develop.u('flash'), rest.flash);
      gl.uniform1i(develop.u('picture'), 0);
      gl.uniform1i(develop.u('bloom'), 1);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, glow.tex);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, picture.tex);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    resize() {
      light?.drop();
      light = createLight(gl, canvas.width, canvas.height);
    },
    write(text) {
      if (own) gl.deleteTexture(own);
      own = printWords(gl, ...CELL, [[text, 2, CELL[1] / 2]], ui);
    },
    drop() {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}

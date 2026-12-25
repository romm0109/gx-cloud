// Draws one frame of the launch: the run's cards, the trails of fire between them, the explosions
// they set off and the sparks, then bloom and film grade. Which run, and how the camera sees it, is
// the film's; `launch.ts` owns the clock and the canvas.
import { along, BANG, burnt, passes, type Film, type Vec } from './graph';
import { createLight, createProgram, printWords } from './gl';
import {
  BLAST_F,
  BLAST_V,
  CARD_F,
  CARD_V,
  FINAL,
  QUAD,
  SMOKE,
  SPARK_F,
  SPARK_V,
  TRAIL_F,
  TRAIL_V,
} from './shaders';

const STEPS = 72;
/** A title's place in the picture of titles, at three times the app's size. */
const CELL = [540, 84] as const;
const COLUMNS = 4;

export interface Stage {
  draw(t: number): void;
  lose(): void;
}

/** `at` is the clicked point, from -1 to 1 on both axes. */
export function createStage(
  canvas: HTMLCanvasElement,
  at: [number, number],
  play: Film,
): Stage | null {
  const gl = canvas.getContext('webgl2', {
    alpha: true,
    antialias: false,
    depth: false,
    powerPreference: 'high-performance',
  });
  if (!gl) return null;
  const { width: W, height: H } = canvas;
  const { spots, trails, meet } = play;

  const smoke = createProgram(gl, QUAD, SMOKE);
  const trail = createProgram(gl, TRAIL_V, TRAIL_F);
  const blast = createProgram(gl, BLAST_V, BLAST_F);
  const card = createProgram(gl, CARD_V, CARD_F);
  const spark = createProgram(gl, SPARK_V, SPARK_F);
  const final = createProgram(gl, QUAD, FINAL);
  const light = createLight(gl, W, H);
  if (!smoke || !trail || !blast || !card || !spark || !final || !light)
    return null;
  const { picture } = light;

  const mesh = (data: number[], sizes: number[], each = 0) => {
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(data), gl.STATIC_DRAW);
    const stride = sizes.reduce((a, b) => a + b, 0) * 4;
    let offset = 0;
    sizes.forEach((n, i) => {
      gl.enableVertexAttribArray(i);
      gl.vertexAttribPointer(i, n, gl.FLOAT, false, stride, offset);
      gl.vertexAttribDivisor(i, each);
      offset += n * 4;
    });
    return vao;
  };
  const strip: number[] = [];
  for (let i = 0; i <= STEPS; i++) strip.push(i / STEPS, -1, i / STEPS, 1);
  const ribbon = mesh(strip, [2]);

  const bits: number[] = [];
  const anyWay = (): Vec => {
    const z = Math.random() * 2 - 1;
    const a = Math.random() * Math.PI * 2;
    const r = Math.sqrt(1 - z * z);
    return [Math.cos(a) * r, Math.sin(a) * r, z];
  };
  spots.forEach((s, n) => {
    for (let i = 0; i < (n === 0 ? 420 : 150); i++) {
      const w = anyWay();
      const v = s.reach * (0.5 + Math.random() ** 2 * 2.6);
      bits.push(
        ...s.at,
        w[0] * v,
        w[1] * v,
        w[2] * v,
        s.when,
        0.35 + Math.random() * 0.9,
        0.012 + Math.random() * 0.03,
      );
    }
  });
  for (const line of trails) {
    for (let i = 0; i < 70; i++) {
      const s = Math.random();
      const from = along(line.curve, s);
      const next = along(line.curve, Math.min(1, s + 0.01));
      const w = anyWay();
      const carry = line.home ? 60 : 25;
      const v = 0.6 + Math.random() * 2.4;
      bits.push(
        ...from,
        ...([0, 1, 2] as const).map(
          (k) => w[k] * v + (next[k] - from[k]) * carry * 0.12,
        ),
        passes(line, s),
        0.3 + Math.random() * 0.8,
        0.01 + Math.random() * 0.022,
      );
    }
  }
  const sparks = mesh(bits, [3, 3, 3], 1);
  const empty = gl.createVertexArray();

  // The cards' words, drawn once in the page's own fonts.
  const fonts = getComputedStyle(document.documentElement);
  const rows = Math.ceil(spots.length / COLUMNS);
  const column = (i: number) => i % COLUMNS;
  const line = (i: number) => Math.floor(i / COLUMNS);
  const words = printWords(
    gl,
    CELL[0] * COLUMNS,
    CELL[1] * rows,
    spots.map((s, i) => [
      s.title ?? '',
      column(i) * CELL[0] + 2,
      (line(i) + 0.5) * CELL[1],
    ]),
    `500 51px ${fonts.getPropertyValue('--font-ui') || 'sans-serif'}`,
  );
  const notes = printWords(
    gl,
    540,
    180,
    ['waiting', 'writing', 'merged'].map((text, i) => [text, 2, i * 60 + 30]),
    `400 39px ${fonts.getPropertyValue('--font-code') || 'monospace'}`,
  );

  // Each card starts on its work when the first trail is on its way to it.
  const starts = spots.map((s) =>
    Math.min(
      ...trails
        .filter(
          (l) =>
            Math.hypot(
              ...([0, 1, 2] as const).map((k) => l.curve[3][k] - s.at[k]),
            ) < 1.5,
        )
        .map((l) => l.leaves),
    ),
  );

  const film = (t: number) => {
    const look = play.look(t, W, H, at);
    const { view, eye, right, up: top } = look;
    let energy = 0;
    for (const s of spots)
      if (t >= s.when)
        energy += Math.exp(-(t - s.when) * 2.4) * (s === spots[0] ? 1 : 0.35);
    const depthOf = (p: Vec) =>
      view[3]! * p[0] + view[7]! * p[1] + view[11]! * p[2] + view[15]!;

    gl.bindFramebuffer(gl.FRAMEBUFFER, picture.fb);
    gl.viewport(0, 0, W, H);
    gl.disable(gl.BLEND);
    gl.bindVertexArray(empty);
    gl.useProgram(smoke.p);
    gl.uniform2f(smoke.u('res'), W, H);
    gl.uniform2f(smoke.u('shift'), 0, 0);
    gl.uniform2f(smoke.u('lens'), W / H, 1);
    gl.uniform1f(smoke.u('t'), t);
    gl.uniform1f(smoke.u('energy'), Math.min(2.4, energy));
    gl.uniform1f(smoke.u('roll'), look.roll);
    gl.uniform1f(smoke.u('ahead'), look.ahead);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE);
    gl.useProgram(trail.p);
    gl.bindVertexArray(ribbon);
    gl.uniformMatrix4fv(trail.u('view'), false, view);
    gl.uniform3fv(trail.u('eye'), eye);
    gl.uniform1f(trail.u('t'), t);
    trails.forEach((line, i) => {
      if (t <= play.lines) return;
      const [a, b, c1, d] = line.curve;
      gl.uniform3fv(trail.u('a'), a);
      gl.uniform3fv(trail.u('b'), b);
      gl.uniform3fv(trail.u('c'), c1);
      gl.uniform3fv(trail.u('d'), d);
      gl.uniform1f(
        trail.u('head'),
        t > line.leaves ? burnt(line, t) + 0.001 : -1,
      );
      gl.uniform1f(trail.u('ghost'), Math.min(1, (t - play.lines) / 0.3));
      gl.uniform1f(
        trail.u('size'),
        Math.hypot(d[0] - a[0], d[1] - a[1], d[2] - a[2]),
      );
      gl.uniform1f(trail.u('seed'), i);
      gl.uniform1f(trail.u('wide'), line.home ? 1.5 : 1.1);
      gl.uniform1f(
        trail.u('heat'),
        0.35 + 0.65 * Math.exp(-Math.max(0, t - line.arrives) * 1.5),
      );
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, strip.length / 2);
    });

    // Far to near: each blast, and its card in front of it.
    gl.bindVertexArray(empty);
    const order = spots
      .map((spot, i) => {
        const pose = play.card(i, t, look);
        return { spot, i, pose, depth: depthOf(pose.at) };
      })
      .sort((a, b) => b.depth - a.depth);
    for (const { spot, i, pose, depth } of order) {
      const age = t - spot.when;
      if (age >= 0 && depth > spot.reach * 0.12) {
        gl.useProgram(blast.p);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.uniformMatrix4fv(blast.u('view'), false, view);
        gl.uniform3fv(blast.u('right'), right);
        gl.uniform3fv(blast.u('up'), top);
        gl.uniform3fv(blast.u('at'), pose.at);
        gl.uniform1f(blast.u('reach'), spot.reach);
        gl.uniform1f(blast.u('age'), age);
        gl.uniform1f(blast.u('seed'), i * 0.37);
        gl.uniform1f(blast.u('shock'), i === 0 ? 1 : 0.25);
        gl.uniform1f(
          blast.u('fade'),
          Math.min(1, (depth / spot.reach - 0.12) / 0.5),
        );
        gl.uniform1f(blast.u('fine'), depth < spot.reach * 3 ? 1 : 0);
        gl.uniform1f(
          blast.u('sun'),
          spot.title ? 0 : Math.max(0, 1 - age / 0.7),
        );
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      }
      const size = spot.scale * 232;
      if (!spot.title || depth < size * 0.15) continue;
      gl.useProgram(card.p);
      gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
      gl.uniformMatrix4fv(card.u('view'), false, view);
      gl.uniform3fv(card.u('at'), pose.at);
      gl.uniform3fv(card.u('right'), pose.right);
      gl.uniform3fv(card.u('up'), pose.up);
      gl.uniform1f(card.u('scale'), spot.scale);
      gl.uniform1i(card.u('words'), 0);
      gl.uniform1i(card.u('notes'), 1);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, notes);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, words);
      gl.uniform4f(
        card.u('cell'),
        column(i) / COLUMNS,
        line(i) / rows,
        1 / COLUMNS,
        1 / rows,
      );
      gl.uniform1f(card.u('stage'), age >= 0 ? 2 : t >= starts[i]! ? 1 : 0);
      gl.uniform1f(card.u('fire'), age < 0 ? 0 : 1.5 * Math.exp(-age * 3.6));
      gl.uniform1f(
        card.u('show'),
        Math.max(
          0,
          Math.min(1, (t - BANG) / 0.25) *
            Math.min(1, (depth / size - 0.15) / 0.35),
        ),
      );
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    gl.blendFunc(gl.ONE, gl.ONE);

    gl.useProgram(spark.p);
    gl.bindVertexArray(sparks);
    gl.uniformMatrix4fv(spark.u('view'), false, view);
    gl.uniform1f(spark.u('t'), t);
    gl.uniform1f(spark.u('ratio'), W / H);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, bits.length / 9);
    light.bloom();
  };

  return {
    draw(t) {
      if (t >= BANG && t < meet) film(t);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      gl.bindVertexArray(empty);
      gl.useProgram(final.p);
      gl.uniform2f(final.u('res'), W, H);
      gl.uniform2f(final.u('at'), (at[0] * W) / H, at[1]);
      // Where the camera sees the last one go off.
      const { view } = play.look(Math.min(t, meet), W, H, at);
      const [gx, gy, gz] = spots.at(-1)!.at;
      const seen = (k: number) =>
        view[k]! * gx + view[k + 4]! * gy + view[k + 8]! * gz + view[k + 12]!;
      const far = Math.max(0.1, seen(3));
      gl.uniform2f(final.u('goal'), ((seen(0) / far) * W) / H, seen(1) / far);
      gl.uniform1f(final.u('t'), t);
      gl.uniform1f(final.u('bang'), t - BANG);
      gl.uniform1f(final.u('meet'), t - meet);
      gl.uniform1f(final.u('clear'), play.clear);
      gl.uniform1i(final.u('bare'), meet > BANG ? 0 : 1);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, light.glow.tex);
      gl.uniform1i(final.u('bloom'), 1);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, picture.tex);
      gl.uniform1i(final.u('picture'), 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    },
    lose() {
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    },
  };
}

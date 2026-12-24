// The landing page's backdrop: a dark room with a run of gx Cloud hanging in it as glass task cards.
// It follows the page: the run waits behind the hero, falls apart behind the problem, is mended far
// back behind the walkthrough, lines up as the engine's neat graph around the package.json card, and
// streams into one pull request at the end. The camera pulls focus to the card the pointer is on,
// which lifts towards it; a click sets a run off from the nearest card; what the visitor types
// becomes a card. A lamp moves around by itself. Decorative. Not rendered with reduced motion;
// without WebGL 2 the page has a plain dark backdrop.
import { useEffect, useRef } from 'react';
import { fly, type Vec } from '../launch/graph';
import {
  CAMERA,
  CARDS,
  DRIFT,
  HALF,
  MOOD,
  NOTES,
  PR,
  PRD,
  SCENES,
  STUCK,
  arrivals,
  behind,
  between,
  build,
  hang,
  pose,
  scenePosition,
  sCurve,
  statusAt,
  type Box,
  type Scene,
} from './cards';
import { createStage, type Pane } from './stage';
import { ANSWERS, SHOW_FROM, editWord } from './words';
import './Room.css';

const BLUE: Vec = [0.22, 0.42, 1];
const GREEN: Vec = [0.08, 0.72, 0.34];
const GREY: Vec = [0.2, 0.24, 0.32];
const AMBER: Vec = [0.85, 0.52, 0.2];
/** Seconds from the flash until the first run sets off by itself, and between those. */
const FIRST_RUN = 2.1;
const EACH_RUN = 11;
/** The engine, in the open source scene, keeps running. */
const ENGINE_RUN = 3.4;
/** In the problem's scene, seconds after it begins: the first ✗ lands, and the run is mended. */
const STRIKE_AT = 1.7;
const MEND_AT = 3.4;
/** From the click until the launch's explosion hides the page. */
const COVERED_S = 0.6;
/** How long a finger keeps the focus where it touched. */
const TOUCH_S = 2.5;
/** What each scene's words are; the room is quietest behind the ones on screen. */
const WORDS = [
  '.ls-hero',
  '.ls-problem .ls-h2',
  '.wt-card',
  '.ls-oss-text',
  '.ls-cta-h',
];
const note = (text: (typeof NOTES)[number]) => NOTES.indexOf(text);
const settle = (k: number) => 1 - 2 ** (-10 * Math.min(1, Math.max(0, k)));
const toward = (dt: number, seconds: number) => 1 - Math.exp(-dt / seconds);

/** How long an agent writes a card, in a build. */
const WRITES = 1.1;

/** Runs the room on `canvas` until the returned function is called. `isLive`: the flash may go off. */
function run(canvas: HTMLCanvasElement, isLive: () => boolean): () => void {
  const size = () => {
    const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
    canvas.width = Math.max(1, Math.round(canvas.clientWidth * ratio));
    canvas.height = Math.max(1, Math.round(canvas.clientHeight * ratio));
  };
  size();
  const stage = createStage(canvas);
  if (!stage) return () => undefined;

  const root = document.documentElement;
  const scenes = [...document.querySelectorAll<HTMLElement>('[data-scene]')];
  const engine = document.querySelector<HTMLElement>('.ls-oss-card .mini');
  const heading = document.querySelector<HTMLElement>('.ls-cta-h');
  const problem = document.querySelector<HTMLElement>('.ls-problem');
  /** When the problem's scene began to play, in the room's seconds; null while it doesn't. */
  let brokeAt: number | null = null;
  let mended = false;
  const words = WORDS.flatMap((s) => [
    ...document.querySelectorAll<HTMLElement>(s),
  ]);
  let graph = hang(canvas.width / canvas.height);
  const state = CARDS.map(() => ({
    hitAt: -99,
    on: 0,
    tint: [...GREY] as Vec,
    lift: 0,
    code: 0,
    typed: 0,
  }));
  /** Where each card was on the screen in the last frame, x scaled to the screen's shape. */
  const seen = CARDS.map(() => [9, 9] as [number, number]);
  /** The runs on their way, oldest first: when each began, and when it reaches each card. */
  let runs: { at: number; when: number[]; forward?: boolean }[] = [];
  let t = 0;
  let nextRun = FIRST_RUN;
  let each = EACH_RUN;
  const setOff = (card: number) => {
    runs = [...runs.slice(-2), { at: t, when: arrivals(graph, card) }];
    nextRun = t + each;
  };
  /**
   * A whole build, as the engine does it: every card is written by its agent, with its code under
   * it, once what it waits for is merged.
   */
  let job: { at: number; starts: number[]; done: number[]; ends: number } | null =
    null;
  let built = false;
  const startJob = () => {
    const { starts, done } = build(graph, WRITES);
    const ends = done[PR]! + 4;
    job = { at: t, starts, done, ends };
    built = true;
    for (const card of state) card.hitAt = -99;
    runs = [{ at: t, when: done, forward: true }];
    nextRun = t + ends + 2;
  };

  // The pointer only says where to look: the camera pulls focus there, and leans a little.
  const pointer = { x: 0, y: 0, mouse: false, touched: -99 };
  const toScreen = (e: PointerEvent | MouseEvent) => ({
    x: (e.clientX / window.innerWidth) * 2 - 1,
    y: 1 - (e.clientY / window.innerHeight) * 2,
  });
  const onPointer = (e: PointerEvent) => {
    Object.assign(pointer, toScreen(e));
    if (e.pointerType === 'mouse') pointer.mouse = true;
    else pointer.touched = t;
  };
  const onLeave = () => {
    pointer.mouse = false;
  };
  const pointing = () => pointer.mouse || t - pointer.touched < TOUCH_S;
  const nearest = (x: number, y: number, within: number) => {
    const aspect = canvas.width / canvas.height;
    let best = -1;
    let far = within;
    for (const i of graph.cards) {
      const d = Math.hypot(seen[i]![0] - x * aspect, seen[i]![1] - y);
      if (d < far) [best, far] = [i, d];
    }
    return best;
  };

  let launching = 0;
  const onClick = (e: MouseEvent) => {
    if (
      launching > 0 ||
      (e.target instanceof Element && e.target.closest('a, button'))
    )
      return;
    const p = toScreen(e);
    const card = nearest(p.x, p.y, 9);
    if (card >= 0) setOff(card);
  };

  // What the visitor types becomes a card of its own, and is built while they watch.
  let text = '';
  let idle = 0;
  let typed = 0;
  let answered = false;
  const onKey = (e: KeyboardEvent) => {
    if (!isLive() || launching > 0) return;
    const next = editWord(text, e);
    if (next === null) return;
    // The space bar is part of the word, not a scroll.
    if (e.key === ' ') e.preventDefault();
    text = next;
    idle = 0;
    answered = false;
    if (text.length >= SHOW_FROM) stage.write(text);
  };

  const lamp = { x: 0, y: 0 };
  const lean = { x: 0, y: 0 };
  /** The camera rolls a little with the scroll, like one on a crane. */
  let roll = 0;
  let scrolled = window.scrollY;
  let focus = 0;
  let scene: number | null = null;

  const ownPane = (aspect: number): Pane => {
    const status = answered ? 'merged' : idle > 0.5 ? 'writing' : 'waiting';
    return {
      at: [0, 0.1 - (1 - typed) * 0.6, 3 + typed],
      right: [1, 0, 0],
      up: [0, 1, 0],
      scale: Math.min(0.016, 0.0235 * aspect),
      title: null,
      note: note(status),
      tint: status === 'merged' ? GREEN : BLUE,
      on: status === 'waiting' ? 0.5 : 1,
      hit: answered ? 1.2 * Math.exp(-(idle - 1.1) * 3) : 0,
      show: typed,
      blur: 0,
      dim: 1,
      lamp: behind(lamp.x, lamp.y, 5.5, aspect),
      code: 0,
      typed: 0,
    };
  };

  let frame = 0;
  let last: number | null = null;
  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    const dt = last === null ? 0 : Math.min(0.05, (now - last) / 1000);
    last = now;
    if (!isLive()) return;
    // Once the launch covers all this, it needs the graphics card for itself.
    launching = document.querySelector('[data-launch]') ? launching + dt : 0;
    if (launching > COVERED_S) return;
    t += dt;
    idle += dt;
    const aspect = canvas.width / canvas.height;
    const [w, h] = [window.innerWidth, window.innerHeight];

    // Where the page is: between which two scenes, and how far along.
    const rects = scenes.map((el) => el.getBoundingClientRect());
    const goal = scenePosition(
      // The end's room is in place early, so it is seen with the words.
      rects.map(
        (r, n) => r.top + r.height * (n === rects.length - 1 ? 0.12 : 0.5),
      ),
      h / 2 + 32,
    );
    scene = scene === null ? goal : scene + (goal - scene) * toward(dt, 0.16);
    const k = Math.min(SCENES.length - 2, Math.floor(scene));
    const m = Math.min(1, scene - k);
    const [from, to] = [SCENES[k]!, SCENES[k + 1]!];
    const mood = (key: 'lines' | 'cut' | 'power') =>
      MOOD[from][key] + (MOOD[to][key] - MOOD[from][key]) * m;
    const near = (n: number) => Math.max(0, 1 - Math.abs(scene! - n));
    const ending = near(SCENES.indexOf('end'));
    const engine2 = near(SCENES.indexOf('oss'));
    // The problem plays with its words: at each ✗ a third of the cards drops out of the run, and at
    // "gx Cloud finishes it for you." they are caught, set right and built.
    if (!problem?.classList.contains('is-on')) {
      brokeAt = null;
      mended = false;
    } else brokeAt ??= t;
    const since = brokeAt === null ? -1 : t - brokeAt;
    const caught = Math.min(1, Math.max(0, (since - MEND_AT) / 1.1));
    const mend = caught * caught * (3 - 2 * caught);
    const broken = near(SCENES.indexOf('problem')) * (1 - mend);
    if (mend > 0.5 && !mended) {
      mended = true;
      startJob();
    }

    // The runs: by themselves, and all the time in the engine.
    each = engine2 > 0.5 ? ENGINE_RUN : EACH_RUN;
    if (t > nextRun) {
      if (broken >= 0.3) nextRun = t + 1;
      // The engine, in its own scene, builds over and over.
      else if (built && engine2 <= 0.5) setOff(PRD);
      else startJob();
    }
    if (job && t - job.at > job.ends) job = null;
    for (const r of runs)
      if (!r.forward)
        r.when.forEach((when, i) => {
        if (t >= r.at + when && state[i]!.hitAt < r.at + when)
          state[i]!.hitAt = r.at + when;
      });

    const typing = text.length >= SHOW_FROM;
    if (typing && !answered && idle > 1.1) {
      answered = true;
      const answer = ANSWERS[text.toLowerCase()];
      if (answer) stage.write(answer);
      setOff(PRD);
    }
    if (idle > (ANSWERS[text.toLowerCase()] ? 3.4 : 2.8)) text = '';
    root.toggleAttribute('data-word', typing);
    typed += ((typing ? 1 : 0) - typed) * toward(dt, 0.13);

    // The lamp goes its own way; the camera leans a little towards the pointer.
    lamp.x = 0.12 + 0.68 * Math.sin(t * 0.37 - 1.4);
    lamp.y = 0.36 + 0.36 * Math.sin(t * 0.61);
    const looking = pointing();
    lean.x += ((looking ? pointer.x : 0) - lean.x) * toward(dt, 0.6);
    lean.y += ((looking ? pointer.y : 0) - lean.y) * toward(dt, 0.6);
    // The camera is never still: it glides in from far back when the room comes on, floats a little
    // by itself, pushes in on the way from one scene to the next, and rolls with the scroll.
    const arrive = Math.exp(-t * 1.5);
    const push = Math.sin(Math.PI * m) ** 2;
    const speed = dt > 0 ? (window.scrollY - scrolled) / dt / h : 0;
    scrolled = window.scrollY;
    roll +=
      (Math.max(-1.5, Math.min(1.5, speed)) * 0.022 - roll) * toward(dt, 0.3);
    const look = fly(
      {
        // A camera that has long left the launch's button behind.
        t: 99,
        z: CAMERA + 7 * arrive - 1.3 * push,
        dx: lean.x * 0.35 + Math.sin(t * 0.21) * 0.16,
        dy: lean.y * 0.2 + Math.cos(t * 0.17) * 0.1,
        lean: roll + 0.09 * arrive,
        lens: (Math.atan(HALF / CAMERA) * 360) / Math.PI,
        shake: 0,
        at: [0, 0],
      },
      // No wider lens on phones: their cards hang where they are seen.
      Math.max(canvas.width, canvas.height),
      canvas.height,
    );
    if (aspect < 1) for (const n of [0, 4, 8, 12]) look.view[n]! /= aspect;
    const v = look.view;
    const project = (p: Vec): [number, number] => {
      const d = v[3]! * p[0] + v[7]! * p[1] + v[11]! * p[2] + v[15]!;
      return [
        ((v[0]! * p[0] + v[4]! * p[1] + v[8]! * p[2] + v[12]!) / d) * aspect,
        (v[1]! * p[0] + v[5]! * p[1] + v[9]! * p[2] + v[13]!) / d,
      ];
    };

    const boxOf = (el: HTMLElement | null): Box | null => {
      const r = el?.getBoundingClientRect();
      if (!r || r.width === 0) return null;
      return {
        x: ((r.left + r.width / 2) / w) * 2 - 1,
        y: 1 - ((r.top + r.height / 2) / h) * 2,
        w: r.width / w,
        h: r.height / h,
      };
    };
    const boxes = { oss: boxOf(engine), end: boxOf(heading) } as Partial<
      Record<Scene, Box | null>
    >;

    // The card the pointer is on comes into focus and lifts towards it; the rest of the room softens.
    const hover = looking ? nearest(pointer.x, pointer.y, 0.3) : -1;
    const poses = graph.cards.map((i) =>
      between(
        pose(from, i, aspect, graph, boxes[from] ?? null)!,
        pose(to, i, aspect, graph, boxes[to] ?? null)!,
        m,
      ),
    );
    const pr0 = graph.cards.includes(PR)
      ? poses[graph.cards.indexOf(PR)]
      : undefined;
    const sharp =
      hover >= 0
        ? poses[graph.cards.indexOf(hover)]!.at[2] + 1.2
        : looking
          ? -2
          : // At the end, the pull request is what to look at; in its scene, the engine.
            ending > 0.5 && pr0
            ? pr0.at[2]
            : -2.5 * engine2;
    focus += (sharp - focus) * toward(dt, 0.25);

    const panes = graph.cards.map((i, n): Pane => {
      const card = state[i]!;
      const p = poses[n]!;
      const { pace, start } = DRIFT[i]!;
      card.lift += ((i === hover ? 1 : 0) - card.lift) * toward(dt, 0.18);
      // They all come flying out of the flash, the PRD first.
      const come = settle((t - 0.04 - (i / CARDS.length) * 0.35) / 1.5);
      const [x, y, z] = p.at;
      // Dropped out of the run at its ✗, faster and faster, until it is caught.
      const fell = Math.min(1, Math.max(0, (since - STRIKE_AT - (i % 3) * 0.45) / 0.8));
      const drop = fell * fell * (1 - mend) * near(SCENES.indexOf('problem'));
      const at: Vec = [
        x * come + Math.sin(t * pace + start) * 0.07,
        y * come + Math.cos(t * pace * 1.3 + start) * 0.09 - drop * (1.3 + (i % 4) * 0.45),
        -14 + (z + 1.2 * card.lift + 14) * come,
      ];
      // A card the scene hides can't be pointed at.
      seen[i] = p.light < 0.15 ? [9, 9] : project(at);

      const age = t - card.hitAt;
      // The PRD is what starts them all: it never waits, and is never done.
      const always = i === PRD;
      // In a build, a card is written from when its turn comes until it is merged, and stays so.
      const began = job ? t - job.at - job.starts[i]! : -1;
      const ended = job ? t - job.at - job.done[i]! : -1;
      const status = always
        ? 'waiting'
        : !job
          ? statusAt(age)
          : ended >= 0
            ? 'merged'
            : began >= 0
              ? 'writing'
              : 'waiting';
      const hit = job
        ? (began >= 0 ? 0.8 * Math.exp(-began * 3.2) : 0) +
          (ended >= 0 ? 1.1 * Math.exp(-ended * 3.2) : 0)
        : age < 0
          ? 0
          : 1.1 * Math.exp(-age * 3.2);
      const coding =
        job !== null && !always && began >= 0 && ended < 0 && broken <= 0.5;
      if (coding) card.typed = began;
      card.code += ((coding ? 1 : 0) - card.code) * toward(dt, 0.12);
      const done = i === PR && ending > 0.5;
      const stuck = broken > 0.5 && !always;
      const follow = toward(dt, 0.16);
      const tint = stuck
        ? AMBER
        : status === 'merged' || done
          ? GREEN
          : status === 'writing' || always
            ? BLUE
            : GREY;
      card.tint.forEach((c, j) => (card.tint[j] = c + (tint[j]! - c) * follow));
      const flicker =
        0.75 + 0.25 * Math.sin(t * 23 + i * 5) * Math.sin(t * 7 + i);
      const glow = done
        ? 1
        : stuck
          ? 0.35 * flicker
          : status === 'waiting'
            ? always
              ? 0.75
              : 0
            : 1;
      card.on += (glow - card.on) * follow;

      // Turned towards the lamp, the more so the closer it is; flat to the camera when lifted.
      const light = behind(lamp.x, lamp.y, z + 1.7, aspect);
      const [dx, dy] = [light[0] - at[0], light[1] - at[1]];
      const reach = (1 - card.lift) / (1 + (dx * dx + dy * dy) / 9);
      const turn =
        Math.max(-0.5, Math.min(0.5, dx * 0.16)) * reach +
        Math.sin(t * pace * 0.8 + start) * 0.07 * (1 - card.lift);
      const nod = Math.max(-0.4, Math.min(0.4, dy * 0.16)) * reach;
      const right: Vec = [Math.cos(turn), 0, -Math.sin(turn)];
      const up: Vec = [
        -Math.sin(turn) * Math.sin(nod),
        Math.cos(nod),
        -Math.cos(turn) * Math.sin(nod),
      ];
      const tumble = p.tumble * (1 - mend) + drop * (i % 2 ? 0.7 : -0.7);
      const [c, s] = [Math.cos(tumble), Math.sin(tumble)];
      return {
        at,
        right: right.map((r, j) => r * c + up[j]! * s) as Vec,
        up: up.map((u, j) => u * c - right[j]! * s) as Vec,
        scale: p.scale * (1 + card.lift * 0.08),
        title: i,
        note: stuck
          ? note(STUCK[i % STUCK.length]!)
          : done || (status === 'merged' && i === PR)
            ? note('ready for review')
            : always && status === 'waiting'
              ? note('ready to build')
              : note(status),
        tint: card.tint,
        on: Math.max(card.on, card.lift * 0.5),
        hit,
        show: Math.min(1, come * 1.3) * Math.min(1, p.light / 0.3),
        blur:
          Math.min(7, Math.max(0, Math.abs(at[2] - focus) - 0.8) * 1.1) *
          (1 - card.lift) *
          (i === PR ? 1 - ending : 1),
        dim: p.light + (1 - p.light) * card.lift,
        lamp: light,
        code: card.code,
        typed: card.typed,
      };
    });

    // The lines join the cards where they are now.
    const where = new Map(panes.map((p) => [p.title, p.at]));
    const placed = {
      ...graph,
      links: graph.links.map((l) => ({
        ...l,
        curve: sCurve(where.get(l.from)!, where.get(l.to)!),
      })),
    };

    // At the end, every card streams into the pull request.
    const pr = panes.find((p) => p.title === PR);
    const streams =
      pr && ending > 0.02
        ? panes.flatMap((p) => {
            if (p === pr) return [];
            const [a, d] = [p.at, pr.at];
            const bend = (q: number): Vec => [
              a[0] + (d[0] - a[0]) * q,
              a[1] + (d[1] - a[1]) * q * q,
              a[2] + (d[2] - a[2]) * q,
            ];
            return [
              {
                curve: [a, bend(0.4), bend(0.75), d] as [Vec, Vec, Vec, Vec],
                show: ending * 0.5,
              },
            ];
          })
        : [];

    // The words on screen: the room is quietest behind the ones that show the most.
    let quiet: [number, number, number, number] = [0, 0, 0, 0];
    let most = 0;
    for (const el of words) {
      const r = el.getBoundingClientRect();
      const shows =
        Math.max(0, Math.min(r.right, w) - Math.max(r.left, 0)) *
        Math.max(0, Math.min(r.bottom, h) - Math.max(r.top, 0));
      if (shows > most) {
        most = shows;
        quiet = [r.left / w, 1 - r.bottom / h, r.right / w, 1 - r.top / h];
      }
    }

    stage.draw({
      t,
      look,
      run: placed,
      lamp: [lamp.x, lamp.y],
      power:
        mood('power') *
          (1 - broken * 0.3 * (1 - Math.abs(Math.sin(t * 13)) ** 8)) +
        5 * Math.exp(-t * 2.4),
      ages: runs.map((one) =>
        one.when.map((when) => (when === Infinity ? -1 : t - one.at - when)),
      ),
      forward: runs.map((one) => one.forward === true),
      lines: mood('lines') * Math.min(1, Math.max(0, (t - 0.8) / 0.8)),
      cut: mood('cut') * (1 - mend),
      panes: [...panes, ownPane(aspect)],
      streams,
      quiet,
      hush: most > 0 ? 1 - typed : 0,
      flash: 3 * Math.exp(-t * 5),
    });
  };

  const update = () => {
    cancelAnimationFrame(frame);
    last = null;
    if (!document.hidden) frame = requestAnimationFrame(tick);
  };
  const resize = () => {
    size();
    stage.resize();
    graph = hang(canvas.width / canvas.height);
    runs = [];
    job = null;
  };
  const stop = () => cancelAnimationFrame(frame);
  update();
  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', update);
  canvas.addEventListener('webglcontextlost', stop);
  window.addEventListener('pointermove', onPointer, { passive: true });
  window.addEventListener('pointerdown', onPointer, { passive: true });
  root.addEventListener('pointerleave', onLeave);
  window.addEventListener('click', onClick);
  window.addEventListener('keydown', onKey);
  return () => {
    stop();
    window.removeEventListener('resize', resize);
    document.removeEventListener('visibilitychange', update);
    canvas.removeEventListener('webglcontextlost', stop);
    window.removeEventListener('pointermove', onPointer);
    window.removeEventListener('pointerdown', onPointer);
    root.removeEventListener('pointerleave', onLeave);
    window.removeEventListener('click', onClick);
    window.removeEventListener('keydown', onKey);
    root.removeAttribute('data-word');
    stage.drop();
  };
}

/** `live`: the intro is over, so the room may flash into view. */
export function Room({ live }: { live: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const liveRef = useRef(live);
  useEffect(() => {
    liveRef.current = live;
  }, [live]);
  useEffect(() => {
    if (!box.current || typeof WebGL2RenderingContext === 'undefined') return;
    // A canvas of its own each time: one whose context was let go can't be drawn on again.
    const canvas = document.createElement('canvas');
    box.current.append(canvas);
    const stop = run(canvas, () => liveRef.current);
    return () => {
      stop();
      canvas.remove();
    };
  }, []);
  return <div ref={box} className="lr" aria-hidden="true" />;
}

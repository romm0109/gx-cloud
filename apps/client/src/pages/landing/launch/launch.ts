// The launch, between the landing page and sign up or log in: the clicked button goes off, a run of
// the product plays out as a chain reaction (on the first visit), and a ring of light opens onto the
// next page. It plays on a canvas of its own, outside React, so it lives on while the
// route changes underneath it.
import { prefersReducedMotion } from '../motion';
import { comeback } from './comeback';
import { dive } from './dive';
import { BANG } from './graph';
import { createStage } from './stage';

/** The route changes this long before the film opens onto the next page. */
const LEAVE = 0.12;
/** The first visit goes out into a run of the product; a later one goes straight in. */
const FILMS = { dive, comeback };
/** How fast each plays: someone who is back has seen it, and wants to get in. */
const PACE = { dive: 1, comeback: 1.25 };
const DOUBLE_CLICK_MS = 500;

let running = false;

/**
 * Whether the visitor meant to skip. A browser or password manager filling in the log in form sends
 * key events too, with no real key or untrusted; and a double click's second press isn't a new one.
 */
export function isSkip(
  e: Pick<Event, 'type' | 'isTrusted'> & { key?: string },
  sinceStart: number,
): boolean {
  if (!e.isTrusted) return false;
  if (e.type === 'keydown') return !!e.key && e.key !== 'Unidentified';
  return sinceStart > DOUBLE_CLICK_MS;
}

/**
 * Plays the launch from the viewport point (x, y) and calls `leave` once, while nothing of the page
 * shows. A key press or a click during it skips to the next page. Returns false, having done
 * nothing, when it can't play: reduced motion, or no WebGL 2.
 */
export function launch(
  x: number,
  y: number,
  leave: () => void,
  film: keyof typeof FILMS = 'dive',
): boolean {
  if (running) return true;
  if (prefersReducedMotion() || typeof WebGL2RenderingContext === 'undefined')
    return false;
  const play = FILMS[film];
  const pace = PACE[film];
  const END = play.meet + play.clear;
  const canvas = document.createElement('canvas');
  const w = window.innerWidth;
  const h = window.innerHeight;
  // Fire is soft: at most about 1.6 million pixels, scaled up.
  const scale = Math.min(
    window.devicePixelRatio || 1,
    Math.sqrt(1_600_000 / (w * h)),
  );
  canvas.width = Math.round(w * scale);
  canvas.height = Math.round(h * scale);
  canvas.setAttribute('aria-hidden', 'true');
  canvas.dataset.launch = '';
  canvas.style.cssText =
    'position:fixed;inset:0;width:100%;height:100%;z-index:9999;pointer-events:none';
  const stage = createStage(canvas, [(x * 2 - w) / w, (h - y * 2) / h], play);
  if (!stage) return false;
  running = true;
  document.body.append(canvas);

  // The page draws in towards the button, then is blown past the camera.
  const root = document.documentElement;
  const { body } = document;
  const before = {
    root: root.style.background,
    body: body.style.background,
    overflowX: root.style.overflowX,
  };
  root.style.background = body.style.background = '#05060b';
  root.style.overflowX = 'clip';
  const pages = [...document.querySelectorAll<HTMLElement>('#root > *')];
  const pulls = pages.map((el) => {
    const r = el.getBoundingClientRect();
    el.style.transformOrigin = `${x - r.left}px ${y - r.top}px`;
    return el.animate(
      [
        { transform: 'none', easing: 'cubic-bezier(0.7, 0, 0.84, 0)' },
        {
          transform: 'scale(0.94)',
          offset: BANG / (BANG + 0.2),
          easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
        },
        {
          transform: 'scale(2.6)',
        },
      ],
      { duration: ((BANG + 0.2) * 1000) / pace, fill: 'forwards' },
    );
  });

  const started = performance.now();
  let left = false;
  const go = () => {
    if (left) return;
    left = true;
    leave();
    // Whatever page is there now (a new one, or the same one again) is back in its place.
    for (const pull of pulls) pull.cancel();
    for (const el of pages) el.style.transformOrigin = '';
    root.style.background = before.root;
    body.style.background = before.body;
    root.style.overflowX = before.overflowX;
  };
  let frame = 0;
  let last: number | null = null;
  let t = 0;
  const finish = () => {
    cancelAnimationFrame(frame);
    clearTimeout(late);
    window.removeEventListener('keydown', skip);
    window.removeEventListener('pointerdown', skip);
    go();
    canvas.remove();
    stage.lose();
    running = false;
  };
  const skip = (e: Event) => {
    if (isSkip(e, performance.now() - started)) finish();
  };
  const tick = (now: number) => {
    // A slow frame (the next page rendering) delays the film instead of cutting it.
    t += last === null ? 0 : Math.min(0.05, (now - last) / 1000) * pace;
    last = now;
    if (t >= END) return finish();
    if (t >= Math.max(BANG, play.meet - LEAVE)) go();
    stage.draw(t);
    frame = requestAnimationFrame(tick);
  };
  // Whatever happens to the frames (a hidden tab, a lost context), the visitor gets there.
  const late = setTimeout(finish, END * 1000 * 2);
  canvas.addEventListener('webglcontextlost', () => running && finish());
  window.addEventListener('keydown', skip);
  window.addEventListener('pointerdown', skip);
  frame = requestAnimationFrame(tick);
  return true;
}

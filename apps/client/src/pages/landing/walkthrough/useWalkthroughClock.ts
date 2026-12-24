// The walkthrough's clock: one requestAnimationFrame loop that plays the seven chapters one after
// the other, holding on each one's last frame long enough to read its card. Per frame it writes
// the camera and the chapter cards straight to the DOM (no React render), and it
// publishes the time to React at most every 33 ms for everything that changes state.
// Stopped while less than half of the stage is on screen or the tab is hidden.
// Spec: docs/prd/landing-walkthrough.md.
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { CHAPTERS, HOLDS, SPEEDS, camera, chapterAt, chapterEnd, ease } from './timeline';

const MAX_DT = 64;
const PUBLISH_MS = 33;
/** The share of the stage that must be on screen for it to play. */
const VISIBLE = 0.5;
/** Time constant of the cards' crossfade (exponential follow). */
const CARD_TAU = 160;
/** How far a card travels while it fades: up when it leaves forward, from below when it enters. */
const CARD_SHIFT = 46;
const LAST = CHAPTERS.length - 1;

export interface ClockRefs {
  stage: RefObject<HTMLElement | null>;
  world: RefObject<HTMLElement | null>;
  cards: RefObject<(HTMLElement | null)[]>;
}

/** Where the player is: `t` on the timeline, and how long it has held on the chapter's last frame. */
interface Position {
  t: number;
  held: number;
}

export interface WalkthroughClock extends Position {
  status: 'playing' | 'paused' | 'ended';
  /** Plays chapter `i` from its start; out of range does nothing. */
  goTo: (i: number) => void;
  /** Pauses or resumes; after the end, plays again from the first chapter. */
  toggle: () => void;
}

/** `p` after `dt` ms of playing: through the chapter, then its hold, then into the next one. */
function advance(p: Position, dt: number): Position {
  const ch = chapterAt(p.t);
  const end = chapterEnd(ch);
  if (p.t < end) return { t: Math.min(end, p.t + dt * SPEEDS[ch]!), held: 0 };
  if (ch === LAST) return p;
  const held = p.held + dt;
  return held >= HOLDS[ch]! ? { t: CHAPTERS[ch + 1]!, held: 0 } : { t: p.t, held };
}

/** True when the key press is meant for a field the visitor is typing in. */
const isTyping = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));

/**
 * Runs the clock while `enabled`. With `centred`, the cards are vertically centred in their slot
 * (desktop); without it they sit at its top (phone).
 */
export function useWalkthroughClock(
  refs: ClockRefs,
  { enabled, centred }: { enabled: boolean; centred: boolean },
): WalkthroughClock {
  const pos = useRef<Position>({ t: 0, held: 0 });
  const pausedRef = useRef(false);
  const [shown, setShown] = useState<Position>(pos.current);
  const [paused, setPausedState] = useState(false);

  const setPaused = useCallback((value: boolean) => {
    pausedRef.current = value;
    setPausedState(value);
  }, []);
  const goTo = useCallback(
    (i: number) => {
      const start = CHAPTERS[i];
      if (start === undefined) return;
      pos.current = { t: start, held: 0 };
      setShown(pos.current);
      setPaused(false);
    },
    [setPaused],
  );
  const toggle = useCallback(() => {
    if (pos.current.t >= chapterEnd(LAST)) goTo(0);
    else setPaused(!pausedRef.current);
  }, [goTo, setPaused]);

  useEffect(() => {
    if (!enabled) return;
    const cardA: number[] = [];
    let frame: number | null = null;
    let last: number | null = null;
    let published: Position | null = null;
    let publishedAt = -Infinity;
    // With an observer, wait for its first report: nothing plays before the stage is reached.
    let onScreen = typeof IntersectionObserver !== 'function';

    const writeFrame = (dt: number) => {
      const cur = pos.current.t;
      const ch = chapterAt(cur);
      const world = refs.world.current;
      if (world) world.style.transform = camera(cur);
      const k = 1 - Math.exp(-dt / CARD_TAU);
      (refs.cards.current ?? []).forEach((card, i) => {
        if (!card) return;
        const prev = cardA[i] ?? (i === ch ? 1 : 0);
        const a = prev + ((i === ch ? 1 : 0) - prev) * k;
        cardA[i] = a;
        const e = ease(Math.min(1, Math.max(0, a)));
        const y = (1 - e) * CARD_SHIFT * (i < ch ? -1 : 1);
        const move = centred ? `calc(-50% + ${y.toFixed(1)}px)` : `${y.toFixed(1)}px`;
        card.style.opacity = e.toFixed(3);
        card.style.filter = `blur(${((1 - e) * 8).toFixed(2)}px)`;
        card.style.transform = `translate3d(0, ${move}, 0) scale(${(0.97 + 0.03 * e).toFixed(4)})`;
        card.style.pointerEvents = e > 0.5 ? 'auto' : 'none';
      });
    };

    const tick = (now: number) => {
      frame = null;
      const dt = last === null ? 0 : Math.min(MAX_DT, Math.max(0, now - last));
      last = now;
      if (!pausedRef.current) pos.current = advance(pos.current, dt);
      writeFrame(dt);
      if (pos.current !== published && now - publishedAt >= PUBLISH_MS) {
        published = pos.current;
        publishedAt = now;
        setShown(published);
      }
      frame = requestAnimationFrame(tick);
    };
    const update = () => {
      const run = onScreen && !document.hidden;
      if (run && frame === null) {
        last = null;
        frame = requestAnimationFrame(tick);
      } else if (!run && frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
    };

    let observer: IntersectionObserver | null = null;
    const stage = refs.stage.current;
    if (stage && typeof IntersectionObserver === 'function') {
      observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (!entry) return;
          onScreen = entry.intersectionRatio >= VISIBLE;
          update();
        },
        { threshold: [0, VISIBLE] },
      );
      observer.observe(stage);
    }
    // The arrow keys work while the stage is on screen, without focusing it first.
    const onKey = (e: KeyboardEvent) => {
      if (!onScreen || e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || isTyping(e.target)) return;
      const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
      if (step) goTo(chapterAt(pos.current.t) + step);
    };
    document.addEventListener('visibilitychange', update);
    window.addEventListener('keydown', onKey);
    update();

    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      observer?.disconnect();
      document.removeEventListener('visibilitychange', update);
      window.removeEventListener('keydown', onKey);
    };
  }, [enabled, centred, refs, goTo]);

  const status = shown.t >= chapterEnd(LAST) ? 'ended' : paused ? 'paused' : 'playing';
  return { ...shown, status, goTo, toggle };
}

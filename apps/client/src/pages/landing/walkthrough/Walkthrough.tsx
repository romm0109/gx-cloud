// "How it works" on the landing page: a whole gx run played as one cinematic graph, full-screen.
// It plays by itself once it is on screen, through all seven chapters. Back, pause, next, the
// chapter rail and the left/right arrow keys move through it; scrolling doesn't. One chapter card shows at a
// time over the stage's left side (desktop) or under it (phone). With reduced motion: the finished graph and all seven
// cards as a list, and no clock. Spec: docs/prd/landing-walkthrough.md.
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { Icon } from '../../../components/Icon';
import { prefersReducedMotion } from '../motion';
import { CHAPTER_COPY, type ChapterCopy } from './chapters';
import { Stage } from './Stage';
import {
  CANVAS_H,
  CANVAS_W,
  CHAPTER_NAMES,
  END,
  POSES,
  chapterAt,
  chapterProgress,
  poseTransform,
  stageView,
} from './timeline';
import { useWalkthroughClock } from './useWalkthroughClock';
import './Walkthrough.css';

/** The middle button: what it does in each state of the player. */
const TOGGLE = {
  playing: { label: 'Pause', icon: 'pause' },
  paused: { label: 'Play', icon: 'play' },
  ended: { label: 'Play again', icon: 'retry' },
} as const;

const STATIC_CAMERA = poseTransform(POSES[1]!);

function ChapterCard({ copy, cardRef }: { copy: ChapterCopy; cardRef?: (el: HTMLElement | null) => void }) {
  return (
    <article className={`wt-card wt-card--${copy.tone}`} ref={cardRef}>
      <span className="wt-card-kicker">{copy.kicker}</span>
      <h3 className="wt-card-title">{copy.title}</h3>
      <p className="wt-card-body">{copy.body}</p>
      {copy.more && <p className="wt-card-more">{copy.more}</p>}
      {copy.rows && (
        <div className="wt-card-rows">
          {copy.rows.map((r) => (
            <div key={r.tag} className={`wt-card-row wt-card-row--${r.tone}`}>
              <span className="wt-card-tag">{r.tag}</span>
              <span>{r.text}</span>
            </div>
          ))}
        </div>
      )}
    </article>
  );
}

/** The canvas x where the graph's nodes start: the chapter's text must end before it. */
const GRAPH_LEFT = 467;

/** Where the canvas goes on a stage `w` wide: centred, or further right when the text needs the room. */
function canvasLeft(w: number, fit: number): number {
  const room = w - CANVAS_W * fit;
  // The same sums as --wt-left and .wt-slot's width in Walkthrough.css.
  const textEnd = Math.max(Math.min(64, Math.max(16, w * 0.05)), (w - 1240) / 2 + 64) + Math.min(400, w * 0.31);
  return Math.max(room / 2, Math.min(room, textEnd - GRAPH_LEFT * fit));
}

/** The stage's size in px, kept current (0 × 0 until measured, and in jsdom). */
function useSize(ref: RefObject<HTMLElement | null>): { w: number; h: number } {
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(() => {
      // The layout size: the player is drawn smaller while it scrolls in.
      const { offsetWidth: w, offsetHeight: h } = el;
      setSize((s) => (s.w === w && s.h === h ? s : { w, h }));
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref]);
  return size;
}

export function Walkthrough({ phone }: { phone: boolean }) {
  const [reduced] = useState(prefersReducedMotion);
  const stageRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const cardRefs = useRef<(HTMLElement | null)[]>([]);
  const refs = useMemo(
    () => ({ stage: stageRef, world: worldRef, cards: cardRefs }),
    [],
  );
  const size = useSize(stageRef);
  // Desktop: the stage fills the screen and the canvas is fitted inside it, centred.
  // Phone and reduced motion: the stage is as wide as the page and as tall as the canvas needs.
  const full = !phone && !reduced;
  const fit = full
    ? size.w > 0 && size.h > 0
      ? Math.min(1.5, size.w / CANVAS_W, size.h / CANVAS_H)
      : 1
    : size.w > 0
      ? Math.min(1, size.w / CANVAS_W)
      : 1;
  const offset = full ? { x: canvasLeft(size.w, fit), y: (size.h - CANVAS_H * fit) / 2 } : { x: 0, y: 0 };
  const { t, held, status, goTo, toggle } = useWalkthroughClock(refs, { enabled: !reduced, centred: !phone });

  const view = stageView(reduced ? END - 1 : t);
  // The stage re-renders only when something it shows changed, not on every published tick.
  const sig = JSON.stringify(view);
  const stage = useMemo(
    () => (
      <Stage
        view={view}
        motion={!reduced}
        staticCamera={reduced ? STATIC_CAMERA : undefined}
        worldRef={worldRef}
      />
    ),
    [sig, reduced],
  );
  const height = full ? undefined : Math.round(CANVAS_H * fit);
  const chapter = chapterAt(t);

  const title = 'One sentence to your agent. One PR per repo.';
  const head = reduced ? (
    <div className="wt-head">
      <span className="sc-kicker">HOW IT WORKS</span>
      <h2 id="landing-how-h" className="sc-h2">
        {title}
      </h2>
    </div>
  ) : (
    <h2 id="landing-how-h" className="sr-only">
      {title}
    </h2>
  );
  const stageBox = (
    <div className={`wt-stage${reduced ? ' is-static' : ''}`} ref={stageRef} style={{ height }} aria-hidden="true">
      <div
        className="wt-canvas"
        style={{ transform: `translate(${offset.x.toFixed(1)}px, ${offset.y.toFixed(1)}px) scale(${fit.toFixed(4)})` }}
      >
        {stage}
      </div>
    </div>
  );

  if (reduced) {
    return (
      <section id="how" className="wt is-static" aria-labelledby="landing-how-h">
        {head}
        {stageBox}
        <ol className="wt-list">
          {CHAPTER_COPY.map((c) => (
            <li key={c.kicker}>
              <ChapterCard copy={c} />
            </li>
          ))}
        </ol>
      </section>
    );
  }

  return (
    <section id="how" data-scene data-chapter={chapter} className="wt is-full" aria-labelledby="landing-how-h">
      {head}
      <div className={`wt-player${phone ? ' is-phone' : ''}${status === 'paused' ? ' is-paused' : ''}`}>
        {!phone && (
          <div className="wt-mark" aria-hidden="true">
            <span key={chapter} className="wt-mark-n">
              {String(chapter + 1).padStart(2, '0')}
            </span>
          </div>
        )}
        {stageBox}
        <div className="wt-controls">
          <div className="wt-btns">
            <button
              type="button"
              className="wt-btn"
              aria-label="Previous step"
              aria-keyshortcuts="ArrowLeft"
              disabled={chapter === 0}
              onClick={() => goTo(chapter - 1)}
            >
              <Icon name="chevronRight" size={20} style={{ transform: 'scaleX(-1)' }} />
            </button>
            <button type="button" className="wt-btn" aria-label={TOGGLE[status].label} onClick={toggle}>
              <Icon name={TOGGLE[status].icon} size={18} />
            </button>
            <button
              type="button"
              className="wt-btn"
              aria-label="Next step"
              aria-keyshortcuts="ArrowRight"
              disabled={chapter === CHAPTER_NAMES.length - 1}
              onClick={() => goTo(chapter + 1)}
            >
              <Icon name="chevronRight" size={20} />
            </button>
          </div>
          <nav className="wt-rail" aria-label="Walkthrough chapters">
            {CHAPTER_NAMES.map((name, i) => (
              <button
                key={name}
                type="button"
                className={`wt-chap${i === chapter ? ' is-on' : ''}`}
                aria-current={i === chapter ? 'step' : undefined}
                onClick={() => goTo(i)}
              >
                <span className="wt-trk">
                  <span className="wt-fill" style={{ width: `${(chapterProgress(i, t, i === chapter ? held : 0) * 100).toFixed(1)}%` }} />
                </span>
                {phone ? String(i + 1).padStart(2, '0') : name}
              </button>
            ))}
          </nav>
        </div>
        <div className="wt-slot">
          {CHAPTER_COPY.map((c, i) => (
            <ChapterCard
              key={c.kicker}
              copy={c}
              cardRef={(el) => {
                cardRefs.current[i] = el;
              }}
            />
          ))}
        </div>
      </div>
    </section>
  );
}

// Scene 1: an agent session that falls apart (failing tests, conflicts, a log flood, a token counter)
// and buries the terminal. Then the camera pulls back: it was all on a laptop, whose lid shuts (what
// "keep this laptop open" forbids), and the room behind the hero comes on around it. Plays once per
// page load, at full length on the first visit and much faster after. A click or tap anywhere, or
// Escape, Enter or Space, skips it. With reduced motion: the hero, at once, no timers.
import { useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from 'react';
import { Link } from 'react-router';
import { Logo } from '../../../components/Icon';
import { useScrollLock } from '../../../layout/scrollLock';
import { prefersReducedMotion } from '../motion';
import { Words } from './parts';

type Phase = 'boring' | 'glitch' | 'hero';
const GLITCH_AT = 5600;
/** The lid is shut and the room comes on. */
const ROOM_AT = 6850;
const HERO_AT = 7500;
/** The session's clock starts here: 3h 12m 08s. */
const START_S = 3 * 3600 + 12 * 60 + 8;
/** Someone who has seen the intro gets it this many times faster. */
export const REPEAT_PACE = 3;
const SEEN_KEY = 'gx-intro-seen';

function seenBefore(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === '1';
  } catch {
    return false;
  }
}

function markSeen() {
  try {
    localStorage.setItem(SEEN_KEY, '1');
  } catch {
    /* storage unavailable */
  }
}

function clock(s: number): string {
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return `${h}h ${String(m).padStart(2, '0')}m ${String(sec).padStart(2, '0')}s`;
}

function BoringTerminal({ seconds }: { seconds: number }) {
  return (
    <div className="ls-term">
      <div className="ls-term-bar">
        <span />
        <span />
        <span />
        <span className="ls-term-title">Terminal — claude — 80×24</span>
      </div>
      <div className="ls-term-body">
        <span className="ls-tl" style={{ animationDelay: '0ms' }}>
          $ claude "build the export feature from docs/prd/export.md"
        </span>
        <span className="ls-tl" style={{ animationDelay: '600ms' }}>
          ● Working… ({clock(seconds)} · esc to interrupt)
        </span>
        <span className="ls-tl ls-tl--warn" style={{ animationDelay: '1500ms' }}>
          ⚠ Keep this laptop open. Closing the lid stops the run.
        </span>
        <span className="ls-tl" style={{ animationDelay: '2500ms' }}>
          ◌ Compacting conversation… context 94% full
        </span>
        <span className="ls-tl" style={{ animationDelay: '3400ms' }}>
          ✓ Self-review: looks good to me.
        </span>
        <span className="ls-tl ls-tl--bad" style={{ animationDelay: '4400ms' }}>
          ✗ 14 tests failing. Assumed the wrong table. Starting over…
        </span>
      </div>
    </div>
  );
}

type Tone = 'bad' | 'warn' | 'dim' | 'ok';
interface Pane {
  title: string;
  /** Appears this many ms into the intro. */
  at: number;
  /** Position on the stage, as CSS lengths. */
  pos: { left?: string; right?: string; top?: string; bottom?: string };
  tilt: number;
  lines: [Tone, string][];
  /** Hidden on narrow screens, where it would bury the session. */
  wide?: boolean;
}

/** The windows that pile up around the session. */
const PANES: Pane[] = [
  {
    title: 'agent-2 · vitest',
    at: 700,
    pos: { left: '3%', top: '9%' },
    tilt: -3,
    lines: [
      ['bad', 'FAIL  export.spec.ts > writes CSV'],
      ['bad', 'FAIL  export.spec.ts (retry 2)'],
      ['bad', 'FAIL  export.spec.ts (retry 3)'],
      ['dim', 'Expected 200, received 500'],
    ],
  },
  {
    title: 'git merge agent-1',
    at: 1700,
    pos: { left: '5%', bottom: '12%' },
    tilt: 2,
    lines: [
      ['bad', 'CONFLICT (content): db/schema.ts'],
      ['bad', 'CONFLICT (content): api/export.ts'],
      ['bad', 'CONFLICT (modify/delete): routes.ts'],
      ['warn', 'Automatic merge failed.'],
    ],
  },
  {
    title: 'agent-3',
    at: 2900,
    pos: { left: '18%', top: '58%' },
    tilt: -2,
    wide: true,
    lines: [
      ['dim', 'Rewriting auth module…'],
      ['dim', 'Rewriting auth module… (again)'],
      ['warn', 'Reverted my last 41 changes.'],
    ],
  },
  {
    title: 'npm install',
    at: 3700,
    pos: { right: '14%', top: '60%' },
    tilt: 3,
    wide: true,
    lines: [
      ['bad', 'npm ERR! code ERESOLVE'],
      ['bad', 'npm ERR! could not resolve dependency tree'],
      ['dim', 'npm ERR! peer react@"^17" from legacy-grid'],
    ],
  },
  {
    title: 'agent-4',
    at: 4500,
    pos: { left: '30%', top: '14%' },
    tilt: 1.5,
    lines: [
      ['ok', '✓ All tests pass now.'],
      ['warn', '(I deleted the ones that were failing.)'],
    ],
  },
];

const TABS = [
  'claude',
  'claude (2)',
  'zsh',
  'claude (3)',
  'logs',
  'claude — agent-4',
  'zsh (2)',
  'claude (5)',
  'tail -f',
  'claude (6)',
  'htop',
  'claude (7)',
];

const FLOOD = [
  '[agent-2] retrying task 7/12…',
  'ERR  ECONNRESET registry.npmjs.org',
  '[agent-1] editing src/db/schema.ts',
  'WARN rate limited, backing off 30s',
  '[agent-3] editing src/db/schema.ts',
  'ERR  TypeError: cannot read "rows"',
  '[agent-2] rm -rf node_modules',
  'WARN context 99% full, compacting',
  '[agent-4] git push --force',
  'ERR  14 failed, 3 passed',
];

function Mess({ seconds }: { seconds: number }) {
  const tokens = 4.82 + (seconds - START_S) * 0.137;
  return (
    <div className="ls-mess">
      <div className="ls-tabs">
        {TABS.map((t, i) => (
          <span key={t} className="ls-tab" style={{ animationDelay: `${1600 + i * 220}ms` }}>
            {t}
          </span>
        ))}
        <span className="ls-tab ls-tab--more" style={{ animationDelay: `${1600 + TABS.length * 220}ms` }}>
          +25
        </span>
      </div>

      <div className="ls-flood" style={{ animationDelay: '1000ms' }}>
        <div className="ls-pane-bar">
          <i /> agents.log
        </div>
        <div className="ls-flood-body">
          <div className="ls-flood-roll">
            {[...FLOOD, ...FLOOD, ...FLOOD, ...FLOOD].map((l, i) => (
              <span key={i} className={l.startsWith('ERR') ? 'is-bad' : l.startsWith('WARN') ? 'is-warn' : undefined}>
                {l}
              </span>
            ))}
          </div>
        </div>
      </div>

      <div className="ls-main">
        <BoringTerminal seconds={seconds} />
      </div>

      {PANES.map((p) => (
        <div
          key={p.title}
          className={`ls-pane${p.wide ? ' is-wide' : ''}`}
          style={{ ...p.pos, ['--tilt' as string]: `${p.tilt}deg`, animationDelay: `${p.at}ms` }}
        >
          <div className="ls-pane-bar">
            <i /> {p.title}
          </div>
          <div className="ls-pane-body">
            {p.lines.map(([tone, text]) => (
              <span key={text} className={`is-${tone}`}>
                {text}
              </span>
            ))}
          </div>
        </div>
      ))}

      <div className="ls-toast ls-toast--ci" style={{ animationDelay: '1200ms' }}>
        <b>CI #4821 failed</b> · third time today
      </div>
      <div className="ls-toast ls-toast--ctx" style={{ animationDelay: '2300ms' }}>
        <span>Context window</span>
        <span className="ls-meter">
          <span style={{ animationDelay: '2300ms' }} />
        </span>
      </div>
      <div className="ls-toast ls-toast--msg" style={{ animationDelay: '3200ms' }}>
        <b>#eng · 3 new</b> “is the export done yet?”
      </div>
      <div className="ls-toast ls-toast--cost" style={{ animationDelay: '2600ms' }}>
        Tokens burned <b>{tokens.toFixed(2)}M</b> ▲
      </div>
      <div className="ls-alarm" />
    </div>
  );
}

export function Opener({
  ctaTo,
  ctaLabel,
  onHow,
  onHero,
  onRoom,
}: {
  ctaTo: string;
  ctaLabel: string;
  onHow: (e: MouseEvent<HTMLAnchorElement>) => void;
  /** The intro is over and the hero shows. */
  onHero?: () => void;
  /** The room behind the hero may come on: the lid has shut, or the intro was skipped. */
  onRoom?: () => void;
}) {
  const [phase, setPhase] = useState<Phase>(() => (prefersReducedMotion() ? 'hero' : 'boring'));
  const [seconds, setSeconds] = useState(START_S);
  const [room, setRoom] = useState(phase === 'hero');
  const [pace] = useState(() => (seenBefore() ? REPEAT_PACE : 1));
  const sceneRef = useRef<HTMLElement>(null);

  // boring → glitch → hero, one timeout per step; a skip jumps to the hero and the step's timer is cleared.
  useEffect(() => {
    if (phase === 'hero') return;
    const next = setTimeout(
      () => setPhase(phase === 'boring' ? 'glitch' : 'hero'),
      (phase === 'boring' ? GLITCH_AT : HERO_AT - GLITCH_AT) / pace,
    );
    return () => clearTimeout(next);
  }, [phase, pace]);
  useEffect(() => {
    if (phase !== 'glitch') return;
    const lit = setTimeout(() => setRoom(true), (ROOM_AT - GLITCH_AT) / pace);
    return () => clearTimeout(lit);
  }, [phase, pace]);
  const running = phase !== 'hero';
  // The CSS animations and transitions follow the same pace; new ones start on each step, so set it
  // again after every change while the intro runs.
  useLayoutEffect(() => {
    const el = sceneRef.current;
    if (!running || pace === 1 || !el || typeof el.getAnimations !== 'function') return;
    for (const a of el.getAnimations({ subtree: true })) a.playbackRate = pace;
  });
  // Once it has played or been skipped, later visits get the fast one.
  useEffect(() => {
    if (!running) markSeen();
  }, [running]);
  // Escape, Enter or Space skips, as a click anywhere on the intro does.
  useEffect(() => {
    if (!running) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' || e.key === 'Enter' || e.key === ' ') setPhase('hero');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [running]);
  const lit = room || !running;
  const roomRef = useRef(onRoom);
  useEffect(() => {
    roomRef.current = onRoom;
  });
  useEffect(() => {
    if (lit) roomRef.current?.();
  }, [lit]);
  // The intro holds the page at the top, also after a reload further down: wait for it or skip it.
  useScrollLock(running);
  useEffect(() => {
    if (!running) return;
    const before = history.scrollRestoration;
    history.scrollRestoration = 'manual';
    document.documentElement.scrollTop = 0;
    return () => {
      history.scrollRestoration = before;
    };
  }, [running]);
  const heroRef = useRef(onHero);
  useEffect(() => {
    heroRef.current = onHero;
  });
  useEffect(() => {
    if (!running) heroRef.current?.();
  }, [running]);
  useEffect(() => {
    if (!running) return;
    const tick = setInterval(() => setSeconds((s) => s + 1), 1000);
    return () => clearInterval(tick);
  }, [running]);

  return (
    <section
      ref={sceneRef}
      className="ls-scene ls-op is-on"
      data-scene
      onClick={running ? () => setPhase('hero') : undefined}
      data-phase={phase}
      data-room={lit ? '' : undefined}
      aria-labelledby="landing-hero-h"
    >
      {running && (
        <div className="ls-op-boring" aria-hidden="true">
          <div className="ls-lap">
            <div className="ls-op-pull">
              <Mess seconds={seconds} />
              <div className="ls-lid-back">
                <Logo size={64} />
              </div>
            </div>
            <div className="ls-lap-base" />
          </div>
          <p className="ls-op-caption">This is how big features get built with agents today.</p>
          <p className="ls-op-caption ls-op-caption--close">With gx Cloud, you close the laptop.</p>
        </div>
      )}

      <div className="ls-hero">
        <span className="ls-kicker">PRD IN. PULL REQUESTS OUT.</span>
        <h1 id="landing-hero-h" className="ls-hero-h">
          <span className="sr-only">Hand off the spec. Come back to a PR.</span>
          <span className="ls-line">
            <Words text="Hand off the spec." delay={250} step={110} bare />
          </span>
          <span className="ls-line ls-hero-2">
            <Words text="Come back to a PR." delay={900} step={110} bare />
          </span>
        </h1>
        <p className="ls-hero-lead">
          gx Cloud turns a product spec into ready-for-review pull requests. Coding agents build it in
          parallel in an isolated sandbox, independent reviewers check every task, and a recorded demo
          shows you the result. It only stops you when a real decision is needed.
        </p>
        <div className="ls-actions">
          <Link to={ctaTo} className="ls-btn ls-btn--white">
            {ctaLabel}
          </Link>
          <a href="#how" className="ls-btn ls-btn--ghost" onClick={onHow}>
            How it works
          </a>
        </div>
      </div>
    </section>
  );
}

// The walkthrough's stage: the graph world (nodes, edges, orbs, chips, beams) and the screen
// overlays (terminal, question, findings, PR card), drawn from a `StageView`. Decorative: the
// whole stage is aria-hidden, and the chapter cards carry the content.
// It has no background: the graph floats in the page's field of light, which follows the chapters.
// The world is moved per frame by `useWalkthroughClock` through its ref, so React never sets its
// transform (except the static, reduced-motion camera).
import type { CSSProperties, RefObject } from 'react';
import {
  BEAMS,
  EDGES,
  NODES,
  type ChipId,
  type NodeDef,
  type StageView,
} from './timeline';

const CHIP_POS: Record<ChipId, { x: number; y: number }> = {
  at: { x: 532, y: 298 },
  ay: { x: 596, y: 298 },
  al: { x: 664, y: 298 },
  ut: { x: 532, y: 472 },
  uy: { x: 596, y: 472 },
  ul: { x: 664, y: 472 },
  fixer: { x: 560, y: 508 },
  fresh1: { x: 800, y: 104 },
  fresh2: { x: 800, y: 600 },
};

const BURST: readonly [number, number][] = [
  [160, -40], [120, 110], [-40, 150], [-150, 60], [-130, -100],
  [20, -160], [190, 40], [80, -130], [-90, 130], [-180, -20],
];
function Check({ color = 'currentColor' }: { color?: string }) {
  return (
    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="4" strokeLinecap="round" strokeLinejoin="round">
      <path d="M5 12.5l4.5 4.5L19 7.5" />
    </svg>
  );
}

function Shield({ blocking }: { blocking: boolean }) {
  return (
    <svg className="wt-shield" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3l8 3v6c0 4.5-3.4 8-8 9-4.6-1-8-4.5-8-9V6z" />
      <path d={blocking ? 'M9 12l2 2 4-4' : 'M9 12h6'} />
    </svg>
  );
}

function Node({ def, view }: { def: NodeDef; view: StageView['nodes'][keyof StageView['nodes']] }) {
  const style: CSSProperties = { left: def.x, top: def.y, width: def.w, height: def.h };
  return (
    <div
      className={`wt-node wt-node--${def.kind}${view.dim ? ' is-dim' : ''}`}
      data-node={def.id}
      data-state={view.state}
      style={style}
    >
      {def.kind === 'reviewer' ? (
        <Shield blocking={def.id === 'rsec'} />
      ) : (
        <span className={def.kind === 'prd' ? 'wt-st wt-st--doc' : 'wt-st'}>
          {def.kind !== 'prd' && <Check color={def.kind === 'pr' ? 'var(--accent)' : '#0a0a0e'} />}
        </span>
      )}
      <span className="wt-tx">
        <span className="wt-lb">{view.label}</span>
        <span className="wt-sb">{view.sub}</span>
      </span>
      {def.kind !== 'prd' && def.kind !== 'pr' && <span className="wt-bar" />}
    </div>
  );
}

export interface StageProps {
  view: StageView;
  /** Ambient effects and screen overlays (off with reduced motion). */
  motion: boolean;
  /** The world's transform when nothing moves it per frame. */
  staticCamera?: string;
  worldRef?: RefObject<HTMLDivElement | null>;
}

export function Stage({ view, motion, staticCamera, worldRef }: StageProps) {
  const v = view;
  return (
    <>
      <div className="wt-rig">
        <div className={`wt-shake${v.shake && motion ? ' is-on' : ''}`}>
          <div
            className="wt-world"
            ref={worldRef}
            style={{ opacity: v.worldOn ? 1 : 0, transform: staticCamera }}
          >
            <div className={`wt-sandbox${v.sandbox ? ' is-on' : ''}`}>
              <span>ISOLATED SANDBOX · NO CREDENTIALS INSIDE</span>
            </div>
            <svg className="wt-edges" width="1200" height="700" viewBox="0 0 1200 700">
              <defs>
                <linearGradient id="wt-grad" gradientUnits="userSpaceOnUse" x1="200" y1="0" x2="1010" y2="0">
                  <stop offset="0" stopColor="#7aa2ff" />
                  <stop offset=".6" stopColor="#b48cff" />
                  <stop offset="1" stopColor="#4cc38a" />
                </linearGradient>
                <filter id="wt-glow" x="-20%" y="-50%" width="140%" height="200%">
                  <feGaussianBlur stdDeviation="3.5" result="b" />
                  <feMerge>
                    <feMergeNode in="b" />
                    <feMergeNode in="SourceGraphic" />
                  </feMerge>
                </filter>
              </defs>
              {EDGES.map((e) => (
                <path key={e.id} className={`wt-base${v.edges[e.id].drawn ? ' is-on' : ''}`} pathLength={1} d={e.d} />
              ))}
              <g filter="url(#wt-glow)">
                {EDGES.map((e) => (
                  <path key={e.id} className={`wt-flow${v.edges[e.id].flowing ? ' is-on' : ''}`} pathLength={1} d={e.d} />
                ))}
                {BEAMS.map((b) => (
                  <path
                    key={b.id}
                    className={`wt-beam${v.beams[b.id] !== 'off' ? ' is-on' : ''}${v.beams[b.id] === 'red' ? ' is-red' : ''}`}
                    pathLength={1}
                    d={b.d}
                  />
                ))}
              </g>
            </svg>
            {motion && (
              <div className="wt-orbs">
                {EDGES.map((e, i) =>
                  v.edges[e.id].orb ? (
                    <div
                      key={e.id}
                      className={`wt-orb${i >= 7 ? ' wt-orb--review' : ''}`}
                      style={{ offsetPath: `path('${e.d}')`, animationDelay: `${-(i % 3) * 0.45}s` }}
                    />
                  ) : null,
                )}
              </div>
            )}

            {NODES.map((n) => (
              <Node key={n.id} def={n} view={v.nodes[n.id]} />
            ))}

            {(Object.keys(CHIP_POS) as ChipId[]).map((id) => (
              <span
                key={id}
                className={`wt-chip wt-chip--${v.chips[id].tone}${v.chips[id].on ? ' is-on' : ''}`}
                style={{ left: CHIP_POS[id].x, top: CHIP_POS[id].y }}
              >
                {v.chips[id].text}
              </span>
            ))}

            {motion && v.burst && (
              <>
                <div className="wt-ring" />
                <div className="wt-ring" style={{ animationDelay: '.6s' }} />
                <div className="wt-ring" style={{ animationDelay: '1.2s' }} />
                {BURST.map(([dx, dy]) => (
                  <span key={`${dx},${dy}`} className="wt-pt" style={{ '--dx': `${dx}px`, '--dy': `${dy}px` } as CSSProperties} />
                ))}
              </>
            )}
          </div>
        </div>
      </div>

      {motion && (
        <>
          <div className={`wt-ov wt-term${v.terminalAway ? ' is-away' : ''}`}>
            <div className="wt-term-bar">
              <span />
              <span />
              <span />
              <span className="wt-term-title">claude · acme/web</span>
            </div>
            <div className="wt-term-body">
              <span>
                <span className="wt-accent">›</span> {v.typed}
                <span className="wt-caret" />
              </span>
              {v.started && (
                <span className="wt-ok">
                  ✓ <span className="wt-muted">gx Cloud · run started · 6 tasks</span>
                </span>
              )}
            </div>
          </div>

          <div className={`wt-ov wt-card-q${v.question.on ? '' : ' is-off'}`}>
            <span className="wt-ov-kicker wt-need">AUTH · NEEDS YOUR DECISION</span>
            <span className="wt-ov-title">How long should a sign-in last?</span>
            <span className="wt-ov-text">The PRD says "stay signed in" but not for how long. Only Auth, API and UI wait.</span>
            <span className="wt-opts">
              <span className="wt-opt">7 days</span>
              <span className={`wt-opt${v.question.picked ? ' is-picked' : ''}`}>30 days</span>
              <span className="wt-opt">Until they sign out</span>
            </span>
            <span className="wt-ov-note">
              {v.question.answered ? 'Answered. Auth goes on; nothing else was redone.' : 'Sent by email · answer in under a minute'}
            </span>
          </div>

          <div className={`wt-ov wt-card-f${v.findings.on ? '' : ' is-off'}`} data-testid="wt-findings">
            <span className="wt-ov-kicker wt-review">REVIEW · 2 REVIEWERS · FRESH CONTEXT</span>
            <span className={`wt-row wt-row--block${v.findings.blocking ? ' is-on' : ''}`}>
              <span className="wt-row-tag">SECURITY · BLOCKING</span>
              <span>The API writes the auth token to the request log.</span>
            </span>
            <span className={`wt-row-fixed${v.findings.fixed ? ' is-on' : ''}`}>✓ Sent back to the API agent. Fixed and re-reviewed.</span>
            <span className={`wt-row wt-row--advice${v.findings.advice ? ' is-on' : ''}`}>
              <span className="wt-row-tag">STYLE · ADVICE</span>
              <span>2 suggestions. Listed in the PR, nothing blocked.</span>
            </span>
          </div>

          <div className={`wt-ov wt-card-pr${v.prCard ? '' : ' is-off'}`}>
            <div className="wt-pr-head">
              <span className="wt-pr-meta">
                <span className="wt-pill">Ready for review</span>
                <span className="wt-mono">acme/web #1</span>
              </span>
              <span className="wt-pr-title">feat: export to CSV</span>
              <span className="wt-pr-sum">6 tasks · 1 decision · 2 reviewers · demo recorded</span>
            </div>
            <div className="wt-pr-body">
              <span className="wt-ov-kicker">RECORDED DEMO</span>
              <div className="wt-demo">
                <div className="wt-demo-bar">
                  <span />
                  <span />
                  <span />
                </div>
                <div className="wt-demo-head">
                  <span>Orders</span>
                  <span className="wt-demo-btn">Export</span>
                </div>
                <div className="wt-demo-rows">
                  <span style={{ width: '92%' }} />
                  <span style={{ width: '78%' }} />
                  <span style={{ width: '85%' }} />
                </div>
                <svg className="wt-demo-cur" viewBox="0 0 24 24">
                  <path d="M4 3l16 8-7 2-3 7z" />
                </svg>
                <span className="wt-demo-toast">orders.csv downloaded</span>
              </div>
            </div>
          </div>

          <div className={`wt-streak${v.flash ? ' is-on' : ''}`} />
        </>
      )}
    </>
  );
}

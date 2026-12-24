// Scenes 2, 4 and 5 of the landing page: the problem, open source and the final call to action.
// Each plays its CSS animation when it arrives on screen.
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { Icon } from '../../../components/Icon';
import { prefersReducedMotion } from '../motion';
import { MiniPackage } from '../MiniUi';
import { Words, useSceneOn } from './parts';

const GITHUB_URL = 'https://github.com/romm0109/graph-execution';
const NPM_URL = 'https://www.npmjs.com/package/graph-execution';
const EXTERNAL = { target: '_blank', rel: 'noopener noreferrer' } as const;

const STRIKES = [
  'Your laptop stays open for hours.',
  'It reviews its own work, and repeats its own mistakes.',
  'One wrong guess, and it builds the wrong thing or starts over.',
];

export function ProblemScene() {
  const [ref, on] = useSceneOn<HTMLElement>();
  return (
    <section ref={ref} data-scene className={`ls-scene ls-dark ls-problem${on ? ' is-on' : ''}`} aria-labelledby="landing-problem-h">
      <div className="ls-inner">
        <span className="ls-kicker ls-kicker--muted">THE PROBLEM</span>
        <h2 id="landing-problem-h" className="ls-h2">
          <span className="sr-only">AI agents can write code. They can't finish a big feature alone.</span>
          <span className="ls-line">
            <Words text="AI agents can write code." bare />
          </span>
          <span className="ls-line ls-dim">
            <Words text="They can't finish a big feature alone." delay={600} bare />
          </span>
        </h2>
        <ul className="ls-strikes">
          {STRIKES.map((s, i) => (
            <li key={s} className="ls-strike" style={{ animationDelay: `${1500 + i * 450}ms` }}>
              <span className="ls-x" aria-hidden="true" style={{ animationDelay: `${1700 + i * 450}ms` }}>
                ✗
              </span>
              {s}
            </li>
          ))}
        </ul>
        <p className="ls-problem-end" style={{ animationDelay: '3100ms' }}>
          gx Cloud finishes it for you.
        </p>
      </div>
    </section>
  );
}

export function OssScene() {
  const [ref, on] = useSceneOn<HTMLElement>();
  return (
    <section ref={ref} data-scene className={`ls-scene ls-dark ls-oss${on ? ' is-on' : ''}`} aria-labelledby="landing-oss-h">
      <div className="ls-inner ls-oss-grid">
        <div className="ls-oss-text">
          <span className="ls-kicker ls-kicker--muted">OPEN SOURCE</span>
          <h2 id="landing-oss-h" className="ls-h2">
            <Words text="Built on graph-execution." />
          </h2>
          <p className="ls-text ls-fade" style={{ animationDelay: '500ms' }}>
            gx Cloud runs graph-execution, our open-source, MIT-licensed engine that executes a
            dependency graph of tasks with AI coding agents. The cloud runs the same engine for you,
            hosted: no local clone, no task files, no terminal left open.
          </p>
          <div className="ls-actions ls-fade" style={{ animationDelay: '700ms' }}>
            <a href={GITHUB_URL} {...EXTERNAL} className="sc-btn sc-btn-ghost">
              <Icon name="github" />
              View on GitHub
            </a>
            <a href={NPM_URL} {...EXTERNAL} className="landing-link">
              graph-execution on npm
            </a>
          </div>
        </div>
        <div className="ls-oss-card">
          <MiniPackage />
        </div>
      </div>
    </section>
  );
}

function minutes(s: number) {
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function CtaScene({ ctaTo, ctaLabel }: { ctaTo: string; ctaLabel: string }) {
  const [ref, on] = useSceneOn<HTMLElement>();
  const [reduced] = useState(prefersReducedMotion);
  // Time on the page so far (performance.now() counts from page load); ticks only while on screen.
  const [seconds, setSeconds] = useState(() => Math.floor(performance.now() / 1000));
  useEffect(() => {
    if (reduced || !on) return;
    const tick = setInterval(() => setSeconds(Math.floor(performance.now() / 1000)), 1000);
    return () => clearInterval(tick);
  }, [on, reduced]);

  return (
    <section ref={ref} data-scene className={`ls-scene ls-cta${on ? ' is-on' : ''}`} aria-labelledby="landing-cta-h">
      <div className="ls-inner">
        <span className="ls-kicker ls-fade">GET STARTED</span>
        <h2 id="landing-cta-h" className="ls-h2 ls-cta-h">
          <Words text="Your next feature is one sentence away." delay={80} step={70} />
        </h2>
        <p className="ls-cta-line ls-fade" style={{ animationDelay: '520ms' }}>
          Describe the feature once. Come back to a tested pull request with a demo.
        </p>
        <p className="ls-cta-line ls-fade" style={{ animationDelay: '590ms' }}>
          Start with 10 free working hours.
        </p>
        <div className="ls-actions ls-fade" style={{ animationDelay: '660ms' }}>
          <Link to={ctaTo} className="ls-btn ls-btn--white">
            {ctaLabel}
          </Link>
        </div>
        {!reduced && (
          <p className="ls-counter ls-fade" style={{ animationDelay: '900ms' }}>
            You've been reading for <strong>{minutes(seconds)}</strong>. That's longer than
            answering a gx question takes.
          </p>
        )}
      </div>
    </section>
  );
}

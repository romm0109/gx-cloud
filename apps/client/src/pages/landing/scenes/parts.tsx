// Shared pieces of the landing page's full-screen scenes.
import { useEffect, useRef, useState, type RefObject } from 'react';
import { prefersReducedMotion } from '../motion';

/** The share of a scene on screen that counts as arriving at it. */
const ARRIVED = 0.35;

/**
 * Turns true once the scene is `arrived` (35%) on screen and false only when it has left completely, so its
 * CSS animations replay each time it arrives but nothing disappears while any of it is visible. Always true with reduced motion or without IntersectionObserver (everything shows
 * in its final state).
 */
export function useSceneOn<T extends HTMLElement>(arrived = ARRIVED): [RefObject<T | null>, boolean] {
  const ref = useRef<T>(null);
  const [on, setOn] = useState(() => prefersReducedMotion() || typeof IntersectionObserver !== 'function');
  useEffect(() => {
    const el = ref.current;
    if (!el || prefersReducedMotion() || typeof IntersectionObserver !== 'function') return;
    const observer = new IntersectionObserver(
      (entries) => {
        const e = entries[entries.length - 1];
        if (e) setOn((was) => e.intersectionRatio >= arrived || (was && e.isIntersecting));
      },
      { threshold: [0, arrived] },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [arrived]);
  return [ref, on];
}

/**
 * Text whose words drop in one by one (CSS, when an ancestor has `is-on`). Assistive tech and
 * text queries read the plain sentence from an `sr-only` copy; the animated words are
 * `aria-hidden`. With `bare`, no copy: the caller gives one for several lines at once.
 * `delay` and `step` are in ms.
 */
export function Words({ text, delay = 0, step = 70, bare = false }: { text: string; delay?: number; step?: number; bare?: boolean }) {
  return (
    <>
      {!bare && <span className="sr-only">{text}</span>}
      <span aria-hidden="true">
        {text.split(' ').map((w, i) => (
          <span key={i} className="ls-word" style={{ animationDelay: `${delay + i * step}ms` }}>
            {w}
          </span>
        ))}
      </span>
    </>
  );
}

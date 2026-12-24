import type { MouseEvent } from 'react';
import { useNavigate } from 'react-router';
import { launch } from './launch';

const DOORS = 'a[href="/signup"], a[href="/login"]';

/**
 * A capture-phase click handler for the page: plain clicks on a link to sign up or log in play the
 * launch and then go there. Anything else (a new tab, reduced motion, no WebGL) stays a normal link.
 */
export function useLaunch(): (e: MouseEvent) => void {
  const navigate = useNavigate();
  return (e) => {
    if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey)
      return;
    const link =
      e.target instanceof Element
        ? e.target.closest<HTMLAnchorElement>(DOORS)
        : null;
    const to = link?.getAttribute('href');
    if (!link || !to) return;
    const r = link.getBoundingClientRect();
    const leave = () => {
      void navigate(to);
      window.scrollTo(0, 0);
    };
    if (
      launch(
        r.left + r.width / 2,
        r.top + r.height / 2,
        leave,
        to === '/login' ? 'comeback' : 'dive',
      )
    )
      e.preventDefault();
  };
}

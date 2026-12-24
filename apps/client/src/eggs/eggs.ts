// Easter eggs that work on every page: a hello in the console, and the Konami code, which collapses
// the page into a black hole and starts the universe again. (Typing on the landing page is in
// pages/landing/room/words.ts; the 404 page has a black hole of its own.)
import { launch } from '../pages/landing/launch/launch';
import './eggs.css';

const KONAMI = [
  'ArrowUp',
  'ArrowUp',
  'ArrowDown',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'ArrowLeft',
  'ArrowRight',
  'b',
  'a',
];

/** How much of the code is in after `key`, when `at` keys of it were. */
export function konamiStep(at: number, key: string): number {
  const k = key.length === 1 ? key.toLowerCase() : key;
  if (k === KONAMI[at]) return at + 1;
  // A third Up still leaves the first two in place.
  if (k === KONAMI[0]) return at === 2 ? 2 : 1;
  return 0;
}

function say(text: string) {
  const el = document.createElement('div');
  el.className = 'egg-toast';
  el.setAttribute('role', 'status');
  el.textContent = text;
  document.body.append(el);
  setTimeout(() => el.remove(), 7000);
}

/** Call once, at startup. */
export function installEggs(): void {
  console.log(
    '%c●─●─●%c  gx Cloud\n\nYou read the console. We like you.\nGo to the front page and type something: it gets built.\nAnd if the universe ever needs a restart: ↑ ↑ ↓ ↓ ← → ← → B A',
    'color:#b48cff;font-size:18px',
    'color:#7aa2ff;font-size:14px;font-weight:700',
  );
  let at = 0;
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (
      e.target instanceof Element &&
      e.target.closest('input, textarea, select, [contenteditable]')
    )
      return;
    at = konamiStep(at, e.key);
    if (at < KONAMI.length) return;
    at = 0;
    launch(window.innerWidth / 2, window.innerHeight / 2, () =>
      say('Universe restarted. Your runs never noticed.'),
    );
  });
}

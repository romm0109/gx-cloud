// An easter egg: type on the landing page, and it becomes a task card that gets built. This file holds
// the word's rules; Room.tsx listens and draws.

/** A single letter may be a slip of the hand: the card shows from the second one. */
export const SHOW_FROM = 2;
const MAX = 14;

/** What the page says back, once the visitor stops typing. */
export const ANSWERS: Readonly<Record<string, string>> = {
  hello: 'hi, human',
  hi: 'hello, you',
  gx: 'gx cloud',
  '42': "don't panic",
  'ship it': 'shipped',
  thanks: 'any time',
};

type Key = Pick<
  KeyboardEvent,
  'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'target'
>;

/** The word after key `e`, or null when the key isn't meant for it. */
export function editWord(text: string, e: Key): string | null {
  if (e.ctrlKey || e.metaKey || e.altKey) return null;
  if (
    e.target instanceof Element &&
    e.target.closest('input, textarea, select, [contenteditable]')
  )
    return null;
  if (e.key === 'Escape') return text ? '' : null;
  if (e.key === 'Backspace') return text ? text.slice(0, -1) : null;
  // A space starts nothing (it scrolls the page, or presses the focused button).
  if (
    e.key === ' ' &&
    (text.length < SHOW_FROM ||
      (e.target instanceof Element && e.target.closest('a, button')))
  )
    return null;
  if ([...e.key].length !== 1) return null;
  return text.length >= MAX ? text : text + e.key;
}

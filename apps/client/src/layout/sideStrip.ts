/**
 * Side status strip: some phones (the iPhone Duo) draw the clock and Wi-Fi in a
 * column on the right edge instead of along the top.
 *
 * - 'inset': the strip is inside the page, reported as a right safe-area inset.
 *   Safari reports landscape insets on both sides alike (the Duo too), so the
 *   sides can't tell a strip from an iPhone notch. The size can: an iPhone in
 *   landscape is under 500 px tall, the open Duo isn't, and no iPhone reports a
 *   side inset in portrait. A right inset clearly larger than the left one also
 *   counts.
 * - 'outside': the browser keeps the page out of the strip, so the page is
 *   narrower than a phone-sized screen.
 * - null: no strip.
 *
 * Mirrored to `data-strip` on <html> so CSS can lay the rail into the strip.
 */
export type SideStrip = 'inset' | 'outside' | null;

const MIN_STRIP = 40;
/** How much wider the right inset must be than the left one. */
const MIN_ASYMMETRY = 24;
/** Shorter side of the largest screen treated as a phone (the open Duo reports ~669). */
const PHONE_SCREEN_MAX = 700;

export type Insets = { top: number; right: number; bottom: number; left: number };

/** The safe-area insets in CSS px, as the browser reports them. */
export function safeInsets(): Insets {
  if (typeof document === 'undefined' || !document.body)
    return { top: 0, right: 0, bottom: 0, left: 0 };
  const probe = document.createElement('div');
  probe.style.cssText =
    'position:fixed;visibility:hidden;pointer-events:none;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)';
  document.body.appendChild(probe);
  const cs = getComputedStyle(probe);
  const n = (v: string) => parseFloat(v) || 0;
  const r = {
    top: n(cs.paddingTop),
    right: n(cs.paddingRight),
    bottom: n(cs.paddingBottom),
    left: n(cs.paddingLeft),
  };
  probe.remove();
  return r;
}

export function sideStripNow(): SideStrip {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return null;
  if (!window.matchMedia('(pointer: coarse)').matches) return null;
  let strip: SideStrip = null;
  const { left, right } = safeInsets();
  const vw = document.documentElement.clientWidth;
  const vh = document.documentElement.clientHeight;
  const notPhoneLandscape = vh >= vw || Math.min(vw, vh) >= 500;
  if (right >= MIN_STRIP && (right - left >= MIN_ASYMMETRY || notPhoneLandscape)) strip = 'inset';
  else {
    const scr = window.screen;
    const short = scr ? Math.min(scr.width, scr.height) : 0;
    const long = scr ? Math.max(scr.width, scr.height) : 0;
    // The layout viewport (not innerWidth, which shrinks with pinch zoom).
    const w = document.documentElement.clientWidth;
    const h = document.documentElement.clientHeight;
    const screenW = w <= h ? short : long;
    if (short > 0 && short <= PHONE_SCREEN_MAX && screenW - w >= MIN_STRIP) strip = 'outside';
  }
  if (strip) document.documentElement.dataset.strip = strip;
  else delete document.documentElement.dataset.strip;
  return strip;
}

/**
 * Layout breakpoints shared by CSS-in-JS callers and hooks.
 *
 * Two columns need a content width (viewport minus the rail) of at least
 * TWO_COLUMN_MIN = 840 px. The viewport query below is derived from that, and
 * CSS reads the result from html[data-columns='two'] instead of repeating it.
 */
export const PHONE_MAX = 599;
export const RAIL_WIDTH = 72;
/** Minimum content width (excluding the rail) for two columns. */
export const TWO_COLUMN_MIN = 840;
export const TWO_COLUMN_VIEWPORT_MIN = TWO_COLUMN_MIN + RAIL_WIDTH;

export const PHONE_QUERY = `(max-width: ${PHONE_MAX}px)`;
export const RAIL_QUERY = '(min-width: 600px) and (pointer: coarse)';
export const DESKTOP_QUERY =
  '(min-width: 600px) and (pointer: fine), (min-width: 600px) and (pointer: none)';
export const TWO_COLUMN_QUERY = `(min-width: ${TWO_COLUMN_VIEWPORT_MIN}px) and (pointer: coarse)`;

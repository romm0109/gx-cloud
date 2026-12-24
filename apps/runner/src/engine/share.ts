/**
 * Splits the plan's agents at once (`total`) across `n` live engine runs (stacked-slices PRD
 * §7.5): as evenly as it goes, the first ones get the remainder, and each gets at least 1 (so the
 * shares sum to `max(total, n)`).
 */
export function splitAgents(total: number, n: number): number[] {
  if (n <= 0) return [];
  const t = Math.max(1, total);
  return Array.from({ length: n }, (_, i) =>
    Math.max(1, Math.floor(t / n) + (i < t % n ? 1 : 0)),
  );
}

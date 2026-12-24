/**
 * Which section is being read, from each section's top edge relative to the window. The line it
 * is read against sits near the top and slides to the bottom over the last screenful, so short
 * sections at the end, which can never reach the top, still get their turn.
 */
export function sectionInView(
  tops: number[],
  {
    viewport,
    left,
  }: { viewport: number; /** Pixels still to scroll. */ left: number },
): number {
  const near = 160;
  const end = Math.min(1, Math.max(0, 1 - left / viewport));
  const line = near + (viewport - near) * end;
  let found = 0;
  tops.forEach((top, i) => {
    if (top <= line) found = i;
  });
  return found;
}

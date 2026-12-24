/**
 * The spec a slice's engine run gets (R8): the slice's own part of the PRD plus the PRD's Problem
 * and Non-goals sections, so its reviewer and fixer judge only that slice. A slice without an
 * excerpt (a plan from before excerpts) gets the whole PRD.
 */
export function sliceSpec(prd: string, excerpt: string | undefined): string {
  const part = excerpt?.trim();
  if (!part) return prd;
  const context = ['problem', 'non-goals']
    .map((name) => section(prd, name))
    .filter((s): s is string => s !== null);
  return [...context, `## This slice\n\n${part}`].join('\n\n') + '\n';
}

/** The `## <name>` section of a markdown document, heading included (case-insensitive; `Non goals` matches too). */
function section(md: string, name: string): string | null {
  const wanted = name.replace(/[-\s]/g, '');
  const lines = md.split('\n');
  const norm = (h: string) => h.replace(/[-\s:]/g, '').toLowerCase();
  const start = lines.findIndex((l) => {
    const m = /^##\s+(.+?)\s*$/.exec(l);
    return m !== null && norm(m[1]!) === wanted;
  });
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^#{1,2}\s/.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start, end).join('\n').trim();
}

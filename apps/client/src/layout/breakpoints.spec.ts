import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const SRC = join(__dirname, '..');
const ALLOWED_WIDTHS = new Set([598, 599, 600, 601, 839, 840, 841]);

function cssFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory())
      return name === 'node_modules' ? [] : cssFiles(p);
    return name.endsWith('.css') ? [p] : [];
  });
}

/** Replace comments with spaces (keeps offsets and newlines, so line numbers stay right). */
function blankComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '));
}

const lineOf = (css: string, idx: number) =>
  css.slice(0, idx).split('\n').length;

interface Block {
  prelude: string;
  preludeStart: number;
  parents: string[]; // preludes of enclosing blocks
  body: string; // text directly in the block, nested blocks removed
  bodyStart: number;
}

/** Brace-depth parse into blocks (at-rules and style rules). */
function parseBlocks(css: string): Block[] {
  const blocks: Block[] = [];
  const stack: {
    block: Block;
    chunks: { text: string; at: number }[];
    from: number;
  }[] = [];
  let segStart = 0;
  for (let i = 0; i < css.length; i++) {
    const ch = css[i];
    if (ch === '{') {
      const raw = css.slice(segStart, i);
      const lead = raw.length - raw.trimStart().length;
      const top = stack[stack.length - 1];
      if (top)
        top.chunks.push({ text: css.slice(top.from, segStart), at: top.from });
      const block: Block = {
        prelude: raw.trim(),
        preludeStart: segStart + lead,
        parents: stack.map((s) => s.block.prelude),
        body: '',
        bodyStart: i + 1,
      };
      blocks.push(block);
      stack.push({ block, chunks: [], from: i + 1 });
      segStart = i + 1;
    } else if (ch === '}') {
      const top = stack.pop();
      if (top) {
        top.chunks.push({ text: css.slice(top.from, i), at: top.from });
        top.block.body = top.chunks.map((c) => c.text).join('\n');
        top.block.bodyStart = top.chunks[0]?.at ?? top.block.bodyStart;
      }
      const parent = stack[stack.length - 1];
      if (parent) parent.from = i + 1;
      segStart = i + 1;
    } else if (ch === ';') {
      segStart = i + 1;
    }
  }
  return blocks;
}

export function checkWidths(css: string): { line: number; message: string }[] {
  const src = blankComments(css);
  const out: { line: number; message: string }[] = [];
  for (const m of src.matchAll(/@media([^{;]*)\{/g)) {
    for (const w of m[1]!.matchAll(/(min|max)-width\s*:\s*([\d.]+)\s*px/g)) {
      if (!ALLOWED_WIDTHS.has(Number(w[2]))) {
        out.push({
          line: lineOf(src, m.index!),
          message: `${w[1]}-width: ${w[2]}px is not one of 599/600/840`,
        });
      }
    }
  }
  return out;
}

export function checkHover(css: string): { line: number; message: string }[] {
  const src = blankComments(css);
  const out: { line: number; message: string }[] = [];
  for (const b of parseBlocks(src)) {
    if (b.prelude.startsWith('@') || !b.prelude.includes(':hover')) continue;
    const guarded = b.parents.some((p) =>
      /^@media[^{]*\(\s*hover\s*:\s*hover\s*\)/.test(p),
    );
    if (!guarded) {
      out.push({
        line: lineOf(src, b.preludeStart),
        message: `:hover outside @media (hover: hover): ${b.prelude.replace(/\s+/g, ' ')}`,
      });
    }
  }
  return out;
}

export function checkViewportHeight(
  css: string,
): { line: number; message: string }[] {
  const src = blankComments(css);
  const out: { line: number; message: string }[] = [];
  for (const b of parseBlocks(src)) {
    if (b.prelude.startsWith('@') && !b.prelude.startsWith('@media')) continue;
    const decls: { prop: string; value: string; at: number }[] = [];
    let at = b.bodyStart;
    for (const part of b.body.split(/[;\n]/)) {
      const m = /^\s*([\w-]+)\s*:\s*(.+?)\s*$/.exec(part);
      if (m) decls.push({ prop: m[1]!, value: m[2]!, at });
      at += part.length + 1;
    }
    decls.forEach((d, i) => {
      if (!/\b100vh\b/.test(d.value)) return;
      const next = decls[i + 1];
      if (!next || next.prop !== d.prop || !/\b100dvh\b/.test(next.value)) {
        out.push({
          line: lineOf(src, d.at),
          message: `${d.prop}: ${d.value} must be followed by a ${d.prop} declaration using 100dvh`,
        });
      }
    });
  }
  return out;
}

describe('CSS layout rules', () => {
  const files = cssFiles(SRC);

  it('finds the stylesheets', () => {
    expect(files.length).toBeGreaterThan(5);
  });

  const checks = [
    ['width media queries use only 599/600/840 px', checkWidths],
    [':hover is nested in @media (hover: hover)', checkHover],
    ['100vh is followed by 100dvh', checkViewportHeight],
  ] as const;

  for (const [name, check] of checks) {
    it(name, () => {
      const problems = files.flatMap((f) =>
        check(readFileSync(f, 'utf8')).map(
          (p) => `${relative(SRC, f)}:${p.line} ${p.message}`,
        ),
      );
      expect(problems).toEqual([]);
    });
  }
});

describe('CSS rule checkers (fixtures)', () => {
  it('flags off-list widths and allows the shared ones', () => {
    expect(
      checkWidths('a {}\n@media (max-width: 640px) { a { color: red } }'),
    ).toEqual([expect.objectContaining({ line: 2 })]);
    expect(
      checkWidths(
        '@media (min-width: 840px) { a { top: 0 } }',
      ),
    ).toEqual([]);
    expect(
      checkWidths(
        '@media (max-width: 599px), (min-width: 600px) { a { top: 0 } }',
      ),
    ).toEqual([]);
  });

  it('flags unguarded :hover, including a combined selector', () => {
    expect(checkHover('a:hover { color: red }')).toHaveLength(1);
    expect(
      checkHover('.a[aria-expanded], .a:hover { color: red }'),
    ).toHaveLength(1);
    expect(
      checkHover('@media (max-width: 599px) { a:hover { color: red } }'),
    ).toHaveLength(1);
    expect(
      checkHover('@media (hover: hover) {\n  a:hover { color: red }\n}'),
    ).toEqual([]);
    expect(checkHover('/* a:hover */ a { color: red }')).toEqual([]);
  });

  it('flags 100vh without a following 100dvh of the same property', () => {
    expect(checkViewportHeight('a {\n  min-height: 100vh;\n}')).toHaveLength(1);
    expect(
      checkViewportHeight('a {\n  min-height: 100vh;\n  height: 100dvh;\n}'),
    ).toHaveLength(1);
    expect(
      checkViewportHeight(
        'a {\n  max-height: calc(100vh - 8px);\n  color: red;\n}',
      ),
    ).toHaveLength(1);
    expect(
      checkViewportHeight(
        'a {\n  min-height: 100vh;\n  min-height: 100dvh;\n}',
      ),
    ).toEqual([]);
    expect(
      checkViewportHeight(
        'a {\n  max-height: calc(100vh - 8px);\n  max-height: calc(100dvh - 8px);\n}',
      ),
    ).toEqual([]);
  });
});

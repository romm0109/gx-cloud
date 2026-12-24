import type { TranscriptStep } from '@graph-execution-cloud/contracts';
import { stripAnsi } from './ansi.js';
import { handleClaude } from './claude.js';
import { handleCodex } from './codex.js';
import type { LineHandler, ParseContext, Step } from './types.js';

export interface RawLine {
  kind?: string;
  text: string;
  added?: number;
  source?: string;
}

const MAX_OUTPUT = 20_000;
/** An action's or note's one-line label. */
const MAX_TEXT = 300;
/** What the agent says is the transcript's content, not a label: kept whole up to this. */
const MAX_MESSAGE = 20_000;

type Obj = Record<string, unknown>;

export function shortPath(p: string): string {
  const wt = /^.*?\/\.graph-execution\/(?:[^/]+\/)?worktrees\/[^/]+\//.exec(p);
  if (wt) return p.slice(wt[0].length);
  const repo = /^.*?\/repos\/[^/]+\/[^/]+\//.exec(p);
  if (repo) return p.slice(repo[0].length);
  return p;
}

const handleOpenCode: LineHandler = (obj, ctx) => {
  const part = obj.part;
  if (obj.type !== 'tool_use' || typeof part !== 'object' || part === null) return false;
  const tool = (part as Obj).tool;
  if (typeof tool !== 'string') return false;
  ctx.push({ kind: 'action', text: `Used ${tool}`, status: 'ok', tool, subject: tool });
  return true;
};

/** Tried in order for every JSON object line; Codex registers here. */
const HANDLERS: LineHandler[] = [handleClaude, handleCodex, handleOpenCode];

function parseObject(text: string): Obj | null {
  const t = text.trim();
  if (!t.startsWith('{')) return null;
  try {
    const v: unknown = JSON.parse(t);
    return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Obj) : null;
  } catch {
    return null;
  }
}

function cut(step: Step): void {
  step.text = stripAnsi(step.text);
  const max = step.kind === 'message' ? MAX_MESSAGE : MAX_TEXT;
  if (step.text.length > max) step.text = step.text.slice(0, max - 1) + '…';
  if (step.output !== undefined) {
    step.output = stripAnsi(step.output);
    if (step.output.length > MAX_OUTPUT) {
      step.output = step.output.slice(-MAX_OUTPUT);
      step.outputTruncated = true;
    }
  }
  step.children?.forEach(cut);
}

/** Like `parseTranscript`, but keeps the internal tool/subject (used by the activity tracker). */
export function buildSteps(lines: readonly RawLine[]): Step[] {
  const top: Step[] = [];
  let openMsg: { step: Step; parent?: Step } | null = null;
  let openChecks: Step | null = null;
  let lastSource: string | null = null;
  let source = 'Coder';
  const byKey = new Map<string, Step>();
  const helpers = new Map<string, Step>();

  const ctx: ParseContext = {
    get source() {
      return source;
    },
    push(partial, parent) {
      openMsg = null;
      const list = parent ? (parent.children ??= []) : top;
      const step: Step = { seq: list.length, source, ...partial };
      list.push(step);
      return step;
    },
    message(text, parent) {
      if (openMsg && openMsg.step.source === source && openMsg.parent === parent) {
        openMsg.step.text += '\n' + text;
        return;
      }
      const step = ctx.push({ kind: 'message', text }, parent);
      openMsg = { step, parent };
    },
    byKey,
    helpers,
    shortPath,
  };

  for (const line of lines) {
    source = line.source || 'Coder';
    if (source !== lastSource) {
      openMsg = null;
      openChecks = null;
      lastSource = source;
    }
    const text = stripAnsi(line.text);

    if (/^Checks round (\d+)$/.test(source)) {
      const n = /^Checks round (\d+)$/.exec(source)![1];
      if (openChecks) openChecks.output += '\n' + text;
      else openChecks = ctx.push({ kind: 'checks', text: `Checks round ${n} failed`, status: 'error', output: text });
      continue;
    }
    if (line.kind === 'tool') {
      ctx.push({ kind: 'action', text, ...(line.added !== undefined ? { added: line.added } : {}) });
      continue;
    }
    if (line.kind === 'shell') {
      ctx.push({ kind: 'action', text: `Ran \`${text}\`` });
      continue;
    }
    const obj = parseObject(text);
    if (!obj) {
      if (openMsg || text.trim() !== '') ctx.message(text);
      continue;
    }
    if (HANDLERS.some((h) => h(obj, ctx))) continue;
    ctx.push({
      kind: 'note',
      text: typeof obj.type === 'string' ? obj.type : 'Unrecognised event',
      output: text,
    });
  }

  // Trailing empty lines of merged messages.
  const trim = (steps: Step[]): void => {
    for (const s of steps) {
      if (s.kind === 'message') s.text = s.text.replace(/(\r?\n[ \t]*)+$/, '');
      if (s.children) trim(s.children);
    }
  };
  trim(top);
  top.forEach(cut);
  return top;
}

function toPublic(s: Step): TranscriptStep {
  const { tool: _tool, subject: _subject, children, ...rest } = s;
  return children ? { ...rest, children: children.map(toPublic) } : rest;
}

export function parseTranscript(lines: readonly RawLine[]): TranscriptStep[] {
  return buildSteps(lines).map(toPublic);
}

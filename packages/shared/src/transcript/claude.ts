import type { LineHandler, ParseContext, Step } from './types.js';

const CLAUDE_TYPES = new Set([
  'assistant',
  'user',
  'system',
  'result',
  'stream_event',
  'tool_progress',
  'rate_limit_event',
  'tool_use_summary',
]);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function describe(
  name: string,
  input: Obj,
  ctx: ParseContext,
): Omit<Step, 'seq' | 'source'> {
  const tool = name;
  const action = (text: string, subject: string): Omit<Step, 'seq' | 'source'> => ({
    kind: 'action',
    text,
    status: 'running',
    tool,
    subject,
  });
  switch (name) {
    case 'Bash': {
      const c = str(input.command);
      return action(`Ran \`${c}\``, c);
    }
    case 'Read': {
      const p = ctx.shortPath(str(input.file_path));
      return action(`Read \`${p}\``, p);
    }
    case 'Write': {
      const p = ctx.shortPath(str(input.file_path));
      return action(`Created \`${p}\``, p);
    }
    case 'Edit':
    case 'MultiEdit': {
      const p = ctx.shortPath(str(input.file_path));
      return action(`Edited \`${p}\``, p);
    }
    case 'NotebookEdit': {
      const p = ctx.shortPath(str(input.notebook_path));
      return action(`Edited \`${p}\``, p);
    }
    case 'Glob': {
      const p = str(input.pattern);
      return action(`Listed files \`${p}\``, p);
    }
    case 'Grep': {
      const p = str(input.pattern);
      return action(`Searched for \`${p}\``, p);
    }
    case 'WebFetch': {
      const u = str(input.url);
      return action(`Fetched ${u}`, u);
    }
    case 'WebSearch': {
      const q = str(input.query);
      return action(`Searched the web for "${q}"`, q);
    }
    case 'TodoWrite':
      return action('Updated the plan', '');
    case 'Agent':
    case 'Task': {
      const d = str(input.description);
      return {
        kind: 'helper',
        text: `Started a helper: ${d}`,
        status: 'running',
        children: [],
        tool,
        subject: d,
      };
    }
    default: {
      const m = /^mcp__(.+?)__(.+)$/.exec(name);
      return action(m ? `Used ${m[1]} · ${m[2]}` : `Used ${name}`, name);
    }
  }
}

function resultContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b): b is Obj => isObj(b) && b.type === 'text' && typeof b.text === 'string')
      .map((b) => b.text as string)
      .join('\n');
  }
  return '';
}

function toolResult(block: Obj, tur: Obj | undefined, ctx: ParseContext): void {
  const id = str(block.tool_use_id);
  const step = ctx.byKey.get(id);
  if (!step) return;
  step.status = block.is_error === true ? 'error' : 'ok';
  const stdout = tur?.stdout;
  step.output = typeof stdout === 'string' && stdout !== '' ? stdout : resultContent(block.content);
  if (step.kind !== 'action') return;
  if (step.tool === 'Write' && tur?.type === 'update') {
    step.text = step.text.replace(/^Created /, 'Wrote ');
  }
  if (
    (step.tool === 'Edit' || step.tool === 'MultiEdit' || step.tool === 'Write') &&
    Array.isArray(tur?.structuredPatch)
  ) {
    let added = 0;
    let deleted = 0;
    for (const hunk of tur.structuredPatch as unknown[]) {
      const lines = isObj(hunk) && Array.isArray(hunk.lines) ? hunk.lines : [];
      for (const l of lines) {
        if (typeof l !== 'string') continue;
        if (l.startsWith('+')) added++;
        else if (l.startsWith('-')) deleted++;
      }
    }
    step.added = added;
    step.deleted = deleted;
  }
}

export const handleClaude: LineHandler = (obj, ctx) => {
  const type = obj.type;
  if (typeof type !== 'string' || !CLAUDE_TYPES.has(type)) return false;

  if (type === 'assistant' || type === 'user') {
    const parentId = obj.parent_tool_use_id;
    const parent = typeof parentId === 'string' ? ctx.helpers.get(parentId) : undefined;
    const message = isObj(obj.message) ? obj.message : {};
    const content = Array.isArray(message.content) ? message.content : [];
    const tur = isObj(obj.tool_use_result) ? obj.tool_use_result : undefined;
    for (const b of content) {
      if (!isObj(b)) continue;
      if (type === 'assistant') {
        if (b.type === 'text') {
          const t = str(b.text);
          if (t.trim() !== '') ctx.message(t, parent);
        } else if (b.type === 'thinking') {
          const t = str(b.thinking);
          if (t !== '') ctx.push({ kind: 'thinking', text: 'Thinking', output: t }, parent);
        } else if (b.type === 'tool_use') {
          const input = isObj(b.input) ? b.input : {};
          const step = ctx.push(describe(str(b.name), input, ctx), parent);
          const id = str(b.id);
          if (id) {
            ctx.byKey.set(id, step);
            if (step.kind === 'helper') ctx.helpers.set(id, step);
          }
        }
      } else if (b.type === 'tool_result') {
        toolResult(b, tur, ctx);
      }
    }
    return true;
  }

  if (type === 'result') {
    if (obj.subtype === 'success' && obj.is_error !== true) {
      ctx.push({ kind: 'result', text: 'Finished', status: 'ok' });
    } else if (obj.subtype === 'success') {
      ctx.push({ kind: 'result', text: `Stopped: ${str(obj.result)}`, status: 'error' });
    } else {
      const errors = Array.isArray(obj.errors) ? obj.errors.map(String).join('; ') : '';
      ctx.push({
        kind: 'result',
        text: `Stopped: ${errors || str(obj.subtype)}`,
        status: 'error',
      });
    }
    return true;
  }

  if (type === 'system') {
    if (obj.subtype === 'compact_boundary') ctx.push({ kind: 'note', text: 'Context compacted' });
    else if (obj.subtype === 'api_retry') ctx.push({ kind: 'note', text: 'Retrying the model API' });
  }
  return true;
};

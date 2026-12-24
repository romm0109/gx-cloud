import type { LineHandler, ParseContext, Step } from './types.js';

const CODEX_TYPES = new Set([
  'thread.started',
  'turn.started',
  'turn.completed',
  'turn.failed',
  'item.started',
  'item.updated',
  'item.completed',
  'error',
]);

type Obj = Record<string, unknown>;
type Status = 'running' | 'ok' | 'error';
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function status(s: unknown): Status {
  if (s === 'in_progress') return 'running';
  if (s === 'failed' || s === 'declined') return 'error';
  return 'ok';
}

/** Creates the step for `key` on first sight, otherwise updates it in place. */
function upsert(
  ctx: ParseContext,
  key: string,
  data: Omit<Step, 'seq' | 'source'>,
): void {
  const step = ctx.byKey.get(key);
  if (!step) {
    ctx.byKey.set(key, ctx.push(data));
    return;
  }
  const { text, status: st, output, tool, subject } = data;
  step.text = text;
  step.status = st;
  if (output !== undefined) step.output = output;
  else delete step.output;
  step.tool = tool;
  step.subject = subject;
}

function item(it: Obj, ctx: ParseContext): void {
  const id = str(it.id);
  const key = `codex:${id}`;
  switch (it.type) {
    case 'agent_message': {
      const t = str(it.text);
      if (t.trim() !== '') ctx.message(t);
      return;
    }
    case 'reasoning': {
      const t = str(it.text);
      if (t === '') return;
      const step = ctx.byKey.get(key);
      if (step) step.output = t;
      else ctx.byKey.set(key, ctx.push({ kind: 'thinking', text: 'Thinking', output: t }));
      return;
    }
    case 'command_execution': {
      const command = str(it.command);
      const code = typeof it.exit_code === 'number' ? it.exit_code : null;
      let st = status(it.status);
      let output = str(it.aggregated_output);
      if (st === 'ok' && code !== null && code !== 0) st = 'error';
      if (st !== 'running' && code !== null && code !== 0) output += `\n(exit code ${code})`;
      upsert(ctx, key, {
        kind: 'action',
        text: `Ran \`${command}\``,
        status: st,
        output,
        tool: 'Bash',
        subject: command,
      });
      return;
    }
    case 'file_change': {
      const changes = Array.isArray(it.changes) ? it.changes : [];
      const st = status(it.status);
      changes.forEach((c, i) => {
        if (!isObj(c)) return;
        const p = ctx.shortPath(str(c.path));
        const verb = c.kind === 'add' ? 'Created' : c.kind === 'delete' ? 'Deleted' : 'Edited';
        upsert(ctx, `${key}:${i}`, {
          kind: 'action',
          text: `${verb} \`${p}\``,
          status: st,
          tool: 'Edit',
          subject: p,
        });
      });
      return;
    }
    case 'mcp_tool_call': {
      const server = str(it.server);
      const tool = str(it.tool);
      const err = isObj(it.error) ? str(it.error.message) : '';
      const content = isObj(it.result) && Array.isArray(it.result.content) ? it.result.content : [];
      const texts = content
        .filter((b): b is Obj => isObj(b) && typeof b.text === 'string')
        .map((b) => b.text as string);
      const output = err || texts.join('\n');
      upsert(ctx, key, {
        kind: 'action',
        text: `Used ${server} · ${tool}`,
        status: err ? 'error' : status(it.status),
        ...(output !== '' ? { output } : {}),
        tool: `mcp__${server}__${tool}`,
        subject: tool,
      });
      return;
    }
    case 'collab_tool_call': {
      if (it.tool !== 'spawn_agent') return;
      const prompt = str(it.prompt) || 'a helper agent';
      const cut = prompt.length > 120 ? prompt.slice(0, 119) + '…' : prompt;
      const st = status(it.status);
      let output: string | undefined;
      if (st !== 'running' && isObj(it.agents_states)) {
        output = Object.values(it.agents_states)
          .map((a) => (isObj(a) ? a.message : null))
          .filter((m): m is string => typeof m === 'string' && m !== '')
          .join('\n\n');
      }
      let step = ctx.byKey.get(key);
      if (!step) {
        step = ctx.push({
          kind: 'helper',
          text: `Started a helper: ${cut}`,
          status: st,
          children: [],
          tool: 'spawn_agent',
          subject: cut,
        });
        ctx.byKey.set(key, step);
      } else step.status = st;
      if (output) step.output = output;
      return;
    }
    case 'web_search': {
      const q = str(it.query);
      const text = `Searched the web for "${q}"`;
      const step = ctx.byKey.get(key);
      if (step) step.text = text;
      else ctx.byKey.set(key, ctx.push({ kind: 'action', text, status: 'ok', tool: 'WebSearch', subject: q }));
      return;
    }
    case 'todo_list': {
      const items = Array.isArray(it.items) ? it.items : [];
      const output = items
        .filter(isObj)
        .map((i) => `${i.completed === true ? '[x]' : '[ ]'} ${str(i.text)}`)
        .join('\n');
      const step = ctx.byKey.get(key);
      if (step) step.output = output;
      else
        ctx.byKey.set(
          key,
          ctx.push({ kind: 'action', text: 'Updated the plan', status: 'ok', output, tool: 'TodoWrite', subject: '' }),
        );
      return;
    }
    case 'error': {
      const text = str(it.message);
      if (!ctx.byKey.has(key)) ctx.byKey.set(key, ctx.push({ kind: 'note', text, status: 'error' }));
      return;
    }
  }
}

export const handleCodex: LineHandler = (obj, ctx) => {
  const type = obj.type;
  if (typeof type !== 'string' || !CODEX_TYPES.has(type)) return false;
  if (type.startsWith('item.')) {
    if (isObj(obj.item)) item(obj.item, ctx);
  } else if (type === 'turn.failed') {
    const msg = isObj(obj.error) ? str(obj.error.message) : '';
    ctx.push({ kind: 'result', text: `Stopped: ${msg}`, status: 'error' });
  } else if (type === 'error') {
    ctx.push({ kind: 'result', text: `Stopped: ${str(obj.message)}`, status: 'error' });
  }
  return true;
};

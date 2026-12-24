import { describe, expect, it } from 'vitest';
import { TranscriptStep } from '@graph-execution-cloud/contracts';
import { load } from './load-fixture.js';
import { parseTranscript } from './parse.js';

const agent = (text: string, source = 'Coder') => ({ kind: 'agent', text, source });
const toolUse = (id: string) =>
  JSON.stringify({
    type: 'assistant',
    message: { content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }] },
    parent_tool_use_id: null,
  });

describe('parseTranscript', () => {
  it('claude-bash', () => {
    const steps = parseTranscript(load('claude-bash.jsonl'));
    expect(steps).toHaveLength(2);
    expect(steps[0]).toMatchObject({
      seq: 0,
      source: 'Coder',
      kind: 'action',
      text: 'Ran `pnpm typecheck 2>&1 | grep -E "error TS" | head -20`',
      status: 'ok',
      output: '(Bash completed with no output)',
    });
    expect(steps[1]).toMatchObject({
      seq: 1,
      text: 'Ran `pnpm nx typecheck runner 2>&1 | grep -v "^$" | head -30`',
      status: 'ok',
    });
    expect(steps[1]!.output).toContain('5 tasks: 4 succeeded');
    expect(steps[1]!.output).not.toContain('\u001b');
  });

  it('claude-full', () => {
    const steps = parseTranscript(load('claude-full.jsonl'));
    const c = (seq: number, rest: object) => ({ seq, source: 'Coder', ...rest });
    expect(steps).toEqual([
      c(0, { kind: 'message', text: "I'll start by reading the file." }),
      c(1, { kind: 'thinking', text: 'Thinking', output: 'Need to check a.ts' }),
      c(2, { kind: 'action', text: 'Read `src/a.ts`', status: 'ok', output: '1\tconst a = 1' }),
      c(3, { kind: 'action', text: 'Edited `src/a.ts`', status: 'ok', output: 'ok', added: 2, deleted: 1 }),
      c(4, { kind: 'action', text: 'Created `src/b.ts`', status: 'ok', output: 'created', added: 0, deleted: 0 }),
      c(5, { kind: 'action', text: 'Searched for `foo`', status: 'ok', output: 'src/a.ts' }),
      c(6, { kind: 'action', text: 'Ran `pnpm test`', status: 'error', output: 'boom' }),
      c(7, {
        kind: 'helper',
        text: 'Started a helper: Find the callers',
        status: 'ok',
        output: 'Found 1 caller',
        children: [
          { seq: 0, source: 'Coder', kind: 'action', text: 'Searched for `callers`', status: 'ok', output: 'a.ts:1' },
        ],
      }),
      c(8, { kind: 'note', text: 'Context compacted' }),
      c(9, { kind: 'note', text: 'brand_new_event', output: '{"type":"brand_new_event"}' }),
      c(10, { kind: 'result', text: 'Finished', status: 'ok' }),
    ]);
  });

  it('mixed', () => {
    expect(parseTranscript(load('mixed.jsonl'))).toEqual([
      { seq: 0, source: 'Coder', kind: 'message', text: 'Hello\nworld' },
      { seq: 1, source: 'Coder stderr', kind: 'message', text: 'warn: something' },
      {
        seq: 2,
        source: 'Checks round 1',
        kind: 'checks',
        text: 'Checks round 1 failed',
        status: 'error',
        output: 'FAIL a.spec.ts\n  expected 1\n2 failed',
      },
      { seq: 3, source: 'Fix round 1', kind: 'action', text: 'Ran `pnpm lint`', status: 'running' },
    ]);
  });

  it('is prefix-stable', () => {
    const lines = load('claude-full.jsonl');
    const all = parseTranscript(lines);
    const part = parseTranscript(lines.slice(0, 10));
    expect(part.map((s) => s.seq)).toEqual(all.slice(0, part.length).map((s) => s.seq));
    expect(part[0]).toEqual(all[0]);
  });

  it('keeps a tool_use without result running', () => {
    expect(parseTranscript([agent(toolUse('x'))])[0]!.status).toBe('running');
  });

  it('keeps an agent message whole and shortens a long action label', () => {
    const text = 'word '.repeat(400).trim();
    const [msg] = parseTranscript([{ text }]);
    expect(msg!.kind).toBe('message');
    expect(msg!.text).toBe(text);
    const [action] = parseTranscript([{ kind: 'shell', text: 'x'.repeat(400) }]);
    expect(action!.text).toHaveLength(300);
    expect(action!.text.endsWith('…')).toBe(true);
  });

  it('keeps the last 20,000 chars of an output', () => {
    const long = 'a'.repeat(5) + 'b'.repeat(20_000);
    const checks = parseTranscript([{ text: long, source: 'Checks round 2' }]);
    expect(checks[0]!.output).toBe('b'.repeat(20_000));
    expect(checks[0]!.outputTruncated).toBe(true);
  });

  it('handles old kinds, OpenCode and blank lines', () => {
    const steps = parseTranscript([
      { kind: 'tool', text: 'Edited x', added: 3 },
      { kind: 'shell', text: 'ls' },
      { text: '' },
      { text: '42' },
      { text: '' },
      { text: JSON.stringify({ type: 'tool_use', part: { tool: 'bash' } }), source: 'Merge' },
    ]);
    expect(steps.map((s) => [s.kind, s.text])).toEqual([
      ['action', 'Edited x'],
      ['action', 'Ran `ls`'],
      ['message', '42'],
      ['action', 'Used bash'],
    ]);
    expect(steps[0]!.added).toBe(3);
  });

  it('accepts every step in the contract', () => {
    for (const f of ['claude-bash.jsonl', 'claude-full.jsonl', 'mixed.jsonl']) {
      for (const s of parseTranscript(load(f))) expect(() => TranscriptStep.parse(s)).not.toThrow();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { TranscriptStep } from '@graph-execution-cloud/contracts';
import { ActivityTracker } from './activity.js';
import { load } from './load-fixture.js';
import { parseTranscript } from './parse.js';

const row = (e: object) => ({ kind: 'agent', text: JSON.stringify(e), source: 'Coder' });
const cmd = (status: string, extra: object = {}) =>
  row({
    type: status === 'in_progress' ? 'item.started' : 'item.completed',
    item: { id: 'c', type: 'command_execution', command: 'ls', aggregated_output: '', exit_code: null, status, ...extra },
  });

describe('codex', () => {
  it('parses the full fixture', () => {
    const c = (seq: number, rest: object) => ({ seq, source: 'Coder', ...rest });
    expect(parseTranscript(load('codex-full.jsonl'))).toEqual([
      c(0, { kind: 'message', text: 'Let me look at the code.' }),
      c(1, { kind: 'thinking', text: 'Thinking', output: 'Plan the change' }),
      c(2, { kind: 'action', text: 'Ran `pnpm test`', status: 'ok', output: 'all passed' }),
      c(3, { kind: 'action', text: 'Ran `pnpm lint`', status: 'error', output: 'lint error\n(exit code 1)' }),
      c(4, { kind: 'action', text: 'Created `src/new.ts`', status: 'ok' }),
      c(5, { kind: 'action', text: 'Edited `src/a.ts`', status: 'ok' }),
      c(6, { kind: 'action', text: 'Deleted `src/old.ts`', status: 'ok' }),
      c(7, { kind: 'action', text: 'Used docs · search', status: 'ok', output: 'found it' }),
      c(8, { kind: 'helper', text: 'Started a helper: Find the callers', status: 'ok', output: 'One caller', children: [] }),
      c(9, { kind: 'action', text: 'Updated the plan', status: 'ok', output: '[x] write\n[ ] test' }),
      c(10, { kind: 'note', text: 'model hiccup', status: 'error' }),
      c(11, { kind: 'result', text: 'Stopped: out of quota', status: 'error' }),
    ]);
  });

  it('keeps a started command running, then updates it in place', () => {
    const started = parseTranscript([cmd('in_progress')]);
    expect(started[0]).toMatchObject({ seq: 0, status: 'running' });
    const done = parseTranscript([cmd('in_progress'), { kind: 'agent', text: 'x', source: 'Coder' }, cmd('completed')]);
    expect(done).toHaveLength(2);
    expect(done[0]).toMatchObject({ seq: 0, status: 'ok' });
  });

  it('treats a non-zero exit as an error', () => {
    expect(parseTranscript([cmd('completed', { exit_code: 2, aggregated_output: 'bad' })])[0]).toMatchObject({
      status: 'error',
      output: 'bad\n(exit code 2)',
    });
  });

  it('has no counts on edits', () => {
    const edit = parseTranscript(load('codex-full.jsonl')).find((s) => s.text === 'Edited `src/a.ts`')!;
    expect(edit).not.toHaveProperty('added');
    expect(edit).not.toHaveProperty('deleted');
  });

  it('hides other collab tools and lifecycle events', () => {
    const steps = parseTranscript([
      row({ type: 'thread.started' }),
      row({ type: 'item.completed', item: { id: 'w', type: 'collab_tool_call', tool: 'wait', status: 'completed' } }),
    ]);
    expect(steps).toEqual([]);
  });

  it('describes a top-level error', () => {
    expect(parseTranscript([row({ type: 'error', message: 'boom' })])[0]).toMatchObject({
      kind: 'result',
      text: 'Stopped: boom',
      status: 'error',
    });
  });

  it('feeds the activity tracker', () => {
    const t = new ActivityTracker();
    t.push(cmd('in_progress'));
    expect(t.latest()).toBe('Running ls');
    t.reset();
    t.push(row({ type: 'item.started', item: { id: 'f', type: 'file_change', changes: [{ path: 'src/a.ts', kind: 'update' }], status: 'in_progress' } }));
    expect(t.latest()).toBe('Editing src/a.ts');
    t.reset();
    t.push(row({ type: 'item.started', item: { id: 'h', type: 'collab_tool_call', tool: 'spawn_agent', prompt: 'Find x', status: 'in_progress' } }));
    expect(t.latest()).toBe('Running a helper: Find x');
  });

  it('passes the contract', () => {
    for (const s of parseTranscript(load('codex-full.jsonl'))) expect(() => TranscriptStep.parse(s)).not.toThrow();
  });
});

import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ActivityRelay, type RelayedActivity } from './activity-relay.js';

/** The real Claude lines in the shared package's fixture, as the follower reports them. */
const lines: { text: string; source: string }[] = readFileSync(
  new URL(
    '../../../../packages/shared/src/transcript/__fixtures__/claude-bash.jsonl',
    import.meta.url,
  ),
  'utf8',
)
  .split('\n')
  .filter((l) => l.trim())
  .map((l) => {
    const row = JSON.parse(l) as { text: string; source?: string };
    return { text: row.text, source: row.source ?? 'Coder' };
  });

const TYPECHECK = 'pnpm typecheck 2>&1 | grep -E "error TS" | head -20';
const RUNNER = 'pnpm nx typecheck runner 2>&1 | grep -v "^$" | head -30';

describe('ActivityRelay', () => {
  let sent: RelayedActivity[];
  let relay: ActivityRelay;

  beforeEach(() => {
    vi.useFakeTimers();
    sent = [];
    relay = new ActivityRelay((e) => sent.push(e));
  });
  afterEach(() => {
    relay.stop();
    vi.useRealTimers();
  });

  it('sends the step and the running action, without a step field', () => {
    relay.setBase('1', 'Coding');
    relay.line('1', lines[0]!);
    expect(sent).toEqual([]);
    vi.advanceTimersByTime(1000);
    expect(sent).toEqual([
      {
        type: 'task_activity',
        engineTaskId: '1',
        activity: `Coding · Running ${TYPECHECK}`,
      },
    ]);
    expect(sent[0]).not.toHaveProperty('step');
  });

  it('sends only changes, at most once every 2 s, and the latest phrase after the interval', () => {
    relay.setBase('1', 'Coding');
    relay.line('1', lines[0]!);
    vi.advanceTimersByTime(1000);
    // Hidden events (task_started, task_notification) change nothing.
    relay.line('1', lines[1]!);
    relay.line('1', lines[2]!);
    vi.advanceTimersByTime(3000);
    expect(sent).toHaveLength(1);

    // The result and the next command arrive within the interval: only the newest is sent.
    relay.line('1', lines[3]!);
    vi.advanceTimersByTime(1000);
    expect(sent.map((e) => e.activity)).toEqual([
      `Coding · Running ${TYPECHECK}`,
      `Coding · Ran ${TYPECHECK}`,
    ]);
    relay.line('1', lines[4]!);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(2);
    vi.advanceTimersByTime(1000);
    expect(sent.at(-1)!.activity).toBe(`Coding · Running ${RUNNER}`);
    expect(sent).toHaveLength(3);
  });

  it('ignores checks output', () => {
    relay.setBase('1', 'Running the checks round 1');
    relay.line('1', { text: 'FAIL src/a.spec.ts', source: 'Checks round 1' });
    vi.advanceTimersByTime(5000);
    expect(sent).toEqual([]);
  });

  it('relays nothing before a step, after a finished task, and starts over on a new step', () => {
    relay.line('1', lines[0]!);
    vi.advanceTimersByTime(5000);
    expect(sent).toEqual([]);

    relay.setBase('1', 'Coding');
    relay.line('1', lines[0]!);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(1);

    relay.setBase('1', null);
    relay.line('1', lines[4]!);
    vi.advanceTimersByTime(5000);
    expect(sent).toHaveLength(1);

    relay.setBase('1', 'Fix round 1');
    relay.line('1', { ...lines[4]!, source: 'Fix round 1' });
    vi.advanceTimersByTime(1000);
    expect(sent.at(-1)!.activity).toBe(`Fix round 1 · Running ${RUNNER}`);
  });

  it('keeps tasks apart and cuts the activity to 300 characters', () => {
    relay.setBase('1', 'Coding');
    relay.setBase('2', 'Coding');
    relay.line('1', lines[0]!);
    const long = JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          {
            type: 'tool_use',
            id: 'toolu_long',
            name: 'Bash',
            input: { command: `echo ${'x'.repeat(500)}` },
          },
        ],
      },
      parent_tool_use_id: null,
    });
    relay.line('2', { text: long, source: 'Coder' });
    vi.advanceTimersByTime(1000);
    expect(sent.map((e) => e.engineTaskId).sort()).toEqual(['1', '2']);
    const two = sent.find((e) => e.engineTaskId === '2')!;
    expect([...two.activity].length).toBeLessThanOrEqual(300);
    expect(two.activity.startsWith('Coding · Running echo xxx')).toBe(true);
  });
});

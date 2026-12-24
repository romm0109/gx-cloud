import { describe, expect, it } from 'vitest';
import { ActivityTracker, latestAction } from './activity.js';
import { parseTranscript } from './parse.js';
import { load } from './load-fixture.js';

describe('ActivityTracker', () => {
  it('follows the latest action', () => {
    const lines = load('claude-bash.jsonl');
    const t = new ActivityTracker();
    expect(t.latest()).toBeNull();
    t.push(lines[0]!);
    expect(t.latest()).toBe('Running pnpm typecheck 2>&1 | grep -E "error TS" | head -20');
    for (const l of lines.slice(1, 4)) t.push(l);
    expect(t.latest()).toBe('Ran pnpm typecheck 2>&1 | grep -E "error TS" | head -20');
    t.push({ text: 'FAIL', source: 'Checks round 1' });
    expect(t.latest()).toBe('Ran pnpm typecheck 2>&1 | grep -E "error TS" | head -20');
    t.reset();
    expect(t.latest()).toBeNull();
  });

  it('returns a helper’s newest child', () => {
    const steps = parseTranscript(load('claude-full.jsonl').slice(0, 22));
    expect(latestAction(steps)?.text).toBe('Searched for `callers`');
  });
});

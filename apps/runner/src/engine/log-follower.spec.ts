import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyLogFile, LogFollower, type FollowedLine } from './log-follower.js';

describe('classifyLogFile', () => {
  it.each([
    ['3.log', { taskId: '3', source: 'Coder' }],
    ['t-2.log', { taskId: 't-2', source: 'Coder' }],
    ['t-2-validate-1.log', { taskId: 't-2', source: 'Checks round 1' }],
    ['task-3-fix-round-2.log', { taskId: '3', source: 'Fix round 2' }],
    ['task-3-merge-resolver.log', { taskId: '3', source: 'Merge' }],
    ['code-review-r1.log', null],
    ['live-test-r2.log', null],
    ['fix-r1.log', null],
    ['fix-r1-v2.log', null],
    ['summary-3.log', null],
    ['integration-api.log', null],
    ['notes.txt', null],
    ['.log', null],
  ])('%s', (name, expected) => {
    expect(classifyLogFile(name)).toEqual(expected);
  });
});

describe('LogFollower', () => {
  let dir: string;
  beforeEach(() => {
    vi.useFakeTimers();
    dir = mkdtempSync(join(tmpdir(), 'follower-'));
  });
  afterEach(() => {
    vi.useRealTimers();
    rmSync(dir, { recursive: true, force: true });
  });

  it('emits new lines once, strips ANSI, joins partial lines and drops run-level files', () => {
    const got: FollowedLine[] = [];
    const f = new LogFollower(dir, (l) => got.push(l), { intervalMs: 2000 });
    writeFileSync(join(dir, '1.log'), '\u001b[32mhello\u001b[0m\n\nsecond');
    writeFileSync(join(dir, 'code-review-r1.log'), 'review\n');
    f.start();
    vi.advanceTimersByTime(2000);
    expect(got).toEqual([{ taskId: '1', source: 'Coder', text: 'hello' }]);

    appendFileSync(join(dir, '1.log'), ' line\nthird\n');
    writeFileSync(join(dir, '2.log'), 'late file\n');
    vi.advanceTimersByTime(2000);
    vi.advanceTimersByTime(2000);
    expect(got).toEqual([
      { taskId: '1', source: 'Coder', text: 'hello' },
      { taskId: '1', source: 'Coder', text: 'second line' },
      { taskId: '1', source: 'Coder', text: 'third' },
      { taskId: '2', source: 'Coder', text: 'late file' },
    ]);

    appendFileSync(join(dir, '1.log'), 'unfinished');
    f.stop();
    expect(got.at(-1)).toEqual({
      taskId: '1',
      source: 'Coder',
      text: 'unfinished',
    });
    const n = got.length;
    vi.advanceTimersByTime(10_000);
    expect(got).toHaveLength(n);
  });

  it('copes with a missing directory', () => {
    mkdirSync(join(dir, 'x'));
    const got: FollowedLine[] = [];
    const f = new LogFollower(join(dir, 'nope'), (l) => got.push(l));
    f.poll();
    f.stop();
    expect(got).toEqual([]);
  });
});

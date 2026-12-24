import { engineOutputReader, type EngineOutputEvent } from './engine-output.js';

const T = new Date('2026-12-11T10:00:00Z');

const result = (out: number) =>
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    usage: { input_tokens: 1, output_tokens: out },
    modelUsage: { 'claude-sonnet-5-5': { outputTokens: out } },
  });

function read(...chunks: string[]): EngineOutputEvent[] {
  const got: EngineOutputEvent[] = [];
  const r = engineOutputReader((e) => got.push(e), () => T);
  for (const c of chunks) r.push(c);
  r.end();
  return got;
}

describe('engineOutputReader: agent usage', () => {
  it('attributes usage lines by their prefix', () => {
    const got = read(
      [
        `[t1] ${result(10)}`,
        `[resolver t2] ${result(20)}`,
        `[fixer fix-r0] ${result(30)}`,
        `[reviewer code-r1] ${result(40)}`,
        `[tester tester-r0] ${result(50)}`,
        `[advisor x] ${result(60)}`,
        '[t1] Running pnpm test',
        `no prefix ${result(70)}`,
        '',
      ].join('\n'),
    );
    expect(
      got.map((e) =>
        e.type === 'agent_usage'
          ? [e.role, e.taskId ?? null, e.usage.outputTokens]
          : null,
      ),
    ).toEqual([
      ['task', 't1', 10],
      ['merge_resolver', 't2', 20],
      ['fixer', null, 30],
      ['reviewer', null, 40],
      ['tester', null, 50],
      ['other', null, 60],
    ]);
  });

  it('reads a line split across chunks, and one with ANSI colours', () => {
    const line = `\x1b[2m[t1] ${result(5)}\x1b[0m\n`;
    const got = read(line.slice(0, 20), line.slice(20));
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ type: 'agent_usage', taskId: 't1' });
  });

  it('keeps going when the handler throws', () => {
    const got: EngineOutputEvent[] = [];
    let first = true;
    const r = engineOutputReader((e) => {
      if (first) {
        first = false;
        throw new Error('boom');
      }
      got.push(e);
    });
    r.push(`[t1] ${result(1)}\n[t2] ${result(2)}\n`);
    expect(got).toHaveLength(1);
  });
});

describe('engineOutputReader: task merges', () => {
  it('records a clean merge', () => {
    expect(read('task t1: merged\n')).toEqual([
      {
        type: 'merge',
        taskId: 't1',
        conflicted: false,
        conflictedFiles: [],
        outcome: 'clean',
        resolverAttempts: 0,
        detail: null,
        finishedAt: T,
      },
    ]);
  });

  it('records a conflict the resolver fixed, with its files and attempts', () => {
    const got = read(
      'task t2: merge conflict in src/a.ts, src/b.ts; running the resolver\n',
      'task t2: resolver conflict markers left in src/a.ts; retry 2/3\n',
      'task t2: merged\n',
    );
    expect(got).toEqual([
      {
        type: 'merge',
        taskId: 't2',
        conflicted: true,
        conflictedFiles: ['src/a.ts', 'src/b.ts'],
        outcome: 'resolved',
        resolverAttempts: 2,
        detail: null,
        startedAt: T,
        finishedAt: T,
      },
    ]);
  });

  it('records an unresolved conflict when the task then fails', () => {
    const got = read(
      'task t3: merge conflict in x.ts; running the resolver\n',
      'task t3 failed: the merge resolver gave up (retry: unclear)\n',
      'task t4 failed: tests fail (retry: likely_to_work)\n',
    );
    expect(got).toEqual([
      expect.objectContaining({
        taskId: 't3',
        outcome: 'unresolved',
        conflictedFiles: ['x.ts'],
        detail: 'the merge resolver gave up',
      }),
    ]);
  });

  it('records a conflict still open when the engine ends as unresolved', () => {
    const got = read('task t5: merge conflict in y.ts; running the resolver\n');
    expect(got).toEqual([
      expect.objectContaining({
        taskId: 't5',
        outcome: 'unresolved',
        detail: 'The engine stopped before the merge finished.',
      }),
    ]);
  });
});

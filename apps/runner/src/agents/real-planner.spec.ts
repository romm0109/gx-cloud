import { testAiWait } from '../test/ai-wait.js';
import { fakeClaude } from '../test/fake-claude.js';

const claude = vi.hoisted(() => ({
  fake: null as null | ReturnType<
    typeof import('../test/fake-claude.js').fakeClaude
  >,
}));
vi.mock('node:child_process', async (orig) => ({
  ...(await orig<typeof import('node:child_process')>()),
  spawn: (...a: Parameters<ReturnType<typeof fakeClaude>['spawn']>) =>
    claude.fake!.spawn(...a),
}));

import { loadPrompt } from './agent-cli.js';
import { planProblems, planResult, RealPlanner, replyProblems, plannerReplySchema, sliceProblems, type PlannerReply } from './real-planner.js';

/** The slice rules of the planner (stacked-slices PRD §7.3). */

const opts = { workdir: '/work', secrets: () => [], timeoutMs: 5000 };
const json = (v: unknown) => JSON.stringify(v);
const prompts = () => claude.fake!.calls.map((c) => c.args[1] ?? c.stdin);
const repos = [
  { runRepoId: 'r-api', fullName: 'acme/api', dir: '/work/repos/acme/api' },
  { runRepoId: 'r-web', fullName: 'acme/web', dir: '/work/repos/acme/web' },
];
const names = repos.map((r) => r.fullName);

beforeEach(() => {
  claude.fake = fakeClaude();
});

const task = (seq: number, slice: number | undefined, repo = 'acme/api', dependsOn: number[] = []) => ({
  seq,
  repo,
  title: `T${seq}`,
  spec: `Spec ${seq}`,
  dependsOn,
  ...(slice === undefined ? {} : { slice }),
});
const slice = (seq: number, parent: number | null = null) => ({
  seq,
  title: `S${seq}`,
  summary: `Slice ${seq} works.`,
  parent,
});
const testCase = (id: string, slice: number | undefined, repo = 'acme/api') => ({
  id,
  title: `Case ${id}`,
  steps: ['Do it'],
  expected: 'It works',
  repo,
  ...(slice === undefined ? {} : { slice }),
});

/** A valid forest: slices 1 and 2 are roots, 3 builds on 1 (api), 4 on 3 (web only). */
const forest = (): PlannerReply => ({
  slices: [slice(1), slice(2), slice(3, 1), slice(4, 3)],
  tasks: [
    task(1, 1),
    task(2, 1, 'acme/api', [1]),
    task(3, 2, 'acme/web'),
    task(4, 3, 'acme/api', [1]),
    task(5, 4, 'acme/web'),
  ],
  testCases: [testCase('TP-1', 1), testCase('TP-2', 2, 'acme/web'), testCase('TP-3', 3, 'joint')],
});
const problemOf = (reply: PlannerReply) => planProblems(reply, names, false, true);

describe('planProblems with slicing', () => {
  it('accepts a valid forest, a dependency on an ancestor slice included', () => {
    expect(problemOf(forest())).toBeNull();
  });

  it('wants slices', () => {
    const { slices: _s, ...reply } = forest();
    expect(problemOf(reply)).toBe('The plan has no slices.');
    expect(problemOf({ ...forest(), slices: [] })).toBe('The plan has no slices.');
  });

  it('rejects a duplicate slice seq', () => {
    const r = forest();
    r.slices!.push(slice(2));
    expect(problemOf(r)).toBe('Two slices have seq 2.');
  });

  it('rejects an unknown parent', () => {
    const r = forest();
    r.slices![1]!.parent = 9;
    expect(problemOf(r)).toBe('Slice 2 has unknown parent 9.');
  });

  it('rejects a parent cycle, a slice that is its own parent included', () => {
    const r = forest();
    r.slices![0]!.parent = 4;
    expect(problemOf(r)).toBe("The slices' parents have a cycle.");
    const self = forest();
    self.slices![1]!.parent = 2;
    expect(problemOf(self)).toBe("The slices' parents have a cycle.");
  });

  it('wants every task in a known slice', () => {
    const unknown = forest();
    unknown.tasks[2]!.slice = 7;
    expect(problemOf(unknown)).toBe('Task 3 names unknown slice 7.');
    const missing = forest();
    delete missing.tasks[2]!.slice;
    expect(problemOf(missing)).toBe('Task 3 has no slice.');
  });

  it('wants every test case in a known slice, joint ones too', () => {
    const unknown = forest();
    unknown.testCases[2]!.slice = 8;
    expect(problemOf(unknown)).toBe('testCases.2.slice: unknown slice 8.');
    const missing = forest();
    delete missing.testCases[1]!.slice;
    expect(problemOf(missing)).toBe('testCases.1.slice: the case has no slice.');
  });

  it('rejects a slice with no tasks', () => {
    const r = forest();
    r.slices!.push(slice(5, 2));
    expect(problemOf(r)).toBe('Slice 5 has no tasks.');
  });

  it('rejects a dependency on a sibling slice or a descendant', () => {
    const sibling = forest();
    // Slices 1 and 2 are both roots; put a slice-2 task in api depending on task 1.
    sibling.tasks.push(task(6, 2, 'acme/api', [1]));
    expect(problemOf(sibling)).toBe(
      "Task 6 (slice 2) depends on task 1 (slice 1), which isn't in slice 2 or below it.",
    );
    const child = forest();
    child.tasks[1]!.dependsOn = [4];
    expect(problemOf(child)).toBe(
      "Task 2 (slice 1) depends on task 4 (slice 3), which isn't in slice 1 or below it.",
    );
  });

  it('keeps the existing rules', () => {
    const r = forest();
    r.tasks[4]!.dependsOn = [1];
    expect(problemOf(r)).toMatch(/dependencies across repos/);
  });

  it('checks no slices without slicing', () => {
    const { slices: _s, ...reply } = forest();
    expect(planProblems(reply, names, false)).toBeNull();
  });
});

describe('RealPlanner with slicing', () => {
  it('adds no Slices section without slicing and ignores slices in the reply', async () => {
    claude.fake!.replies.push(json(forest()));
    const result = await new RealPlanner(opts).plan({ slicing: false, prSize: 'smaller', prd: '# PRD', repos });
    expect(prompts()[0]).not.toContain('## Slices');
    expect(prompts()[0]).not.toContain('{{slices}}');
    if (result.kind !== 'tasks') throw new Error('expected tasks');
    expect(result.slices).toBeUndefined();
    expect(result.tasks).toHaveLength(5);
    expect(result.tasks.every((t) => t.sliceSeq === undefined)).toBe(true);
    expect(result.testCases!.every((c) => c.slice === undefined)).toBe(true);
  });

  it('adds plan-slices-bigger.md with prSize bigger', async () => {
    claude.fake!.replies.push(json(forest()));
    await new RealPlanner(opts).plan({ slicing: true, prSize: 'bigger', prd: '# PRD', repos });
    expect(prompts()[0]).toContain(loadPrompt('plan-slices-bigger'));
    expect(prompts()[0]).not.toContain('1,000–1,500');
    expect(prompts()[0]).not.toContain('{{slices}}');
  });

  it('adds plan-slices.md with prSize smaller', async () => {
    claude.fake!.replies.push(json(forest()));
    await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos });
    expect(prompts()[0]).toContain(loadPrompt('plan-slices'));
    expect(prompts()[0]).toContain('fewer, fuller slices');
    expect(prompts()[0]).not.toContain('{{slices}}');
  });

  it('maps the slices, each task’s slice and each case’s slice', async () => {
    claude.fake!.replies.push(json(forest()));
    const result = await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos });
    if (result.kind !== 'tasks') throw new Error('expected tasks');
    expect(result.slices).toEqual([
      { seq: 1, title: 'S1', summary: 'Slice 1 works.', parentSeq: null, repos: ['r-api'] },
      { seq: 2, title: 'S2', summary: 'Slice 2 works.', parentSeq: null, repos: ['r-web'] },
      { seq: 3, title: 'S3', summary: 'Slice 3 works.', parentSeq: 1, repos: ['r-api'] },
      { seq: 4, title: 'S4', summary: 'Slice 4 works.', parentSeq: 3, repos: ['r-web'] },
    ]);
    expect(result.tasks.map((t) => [t.engineTaskId, t.sliceSeq])).toEqual([
      ['1', 1],
      ['2', 1],
      ['3', 2],
      ['4', 3],
      ['5', 4],
    ]);
    expect(result.testCases!.map((c) => [c.id, c.slice, c.runRepoId])).toEqual([
      ['TP-1', 1, 'r-api'],
      ['TP-2', 2, 'r-web'],
      ['TP-3', 3, null],
    ]);
  });

  it('sends an invalid slice list back and takes the valid retry', async () => {
    const { slices: _s, ...noSlices } = forest();
    claude.fake!.replies.push(json(noSlices), json(forest()));
    const result = await new RealPlanner(opts).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos });
    expect(result.kind === 'tasks' && result.slices).toHaveLength(4);
    expect(prompts()).toHaveLength(2);
    expect(prompts()[1]).toContain('Your previous reply was rejected: The plan has no slices.');
  });

  it('waits when the planner call answers 429 and retries it, without using up the reply-format retry', async () => {
    const ai = testAiWait();
    const { slices: _s, ...noSlices } = forest();
    const rateLimited = {
      raw: json({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 429 rate_limit_error', session_id: 's' }),
      code: 1,
    };
    // The 429, then an invalid reply (the one retry), then a valid one.
    claude.fake!.replies.push(rateLimited, json(noSlices), json(forest()));
    const result = await new RealPlanner({ ...opts, aiWait: () => ai.wait }).plan({ slicing: true, prSize: 'smaller', prd: '# PRD', repos });
    expect(result.kind === 'tasks' && result.slices).toHaveLength(4);
    expect(prompts()).toHaveLength(3);
    // The call after the wait is the same call: its prompt has no rejection in it.
    expect(prompts()[1]).toBe(prompts()[0]);
    expect(prompts()[2]).toContain('Your previous reply was rejected: The plan has no slices.');
    expect(ai.events).toEqual([
      { type: 'ai_waiting', status: 429, step: 'planner' },
      { type: 'ai_resumed' },
    ]);
  });
});

describe('sliceProblems: slices that change the same file must be parent and child (R8)', () => {
  const rs = [{ runRepoId: 'rr1', fullName: 'acme/web' }, { runRepoId: 'rr2', fullName: 'acme/api' }];
  const f = 'apps/client/src/pages/run/RunPage.tsx';
  const t = (seq: number, slice: number, files?: string[], repo = 'acme/web') => ({
    seq, repo, title: `T${seq}`, spec: 's', dependsOn: [], slice, ...(files ? { files } : {}),
  });
  const mk = (tasks: ReturnType<typeof t>[], parents: (number | null)[]): PlannerReply => ({
    tasks,
    testCases: [],
    slices: parents.map((parent, i) => ({ seq: i + 1, title: `S${i + 1}`, summary: '', parent, prdExcerpt: `part ${i + 1}` })),
  });

  it('rejects siblings that share a file', () => {
    const r = mk([t(1, 1, [f]), t(2, 2, ['./' + f])], [null, null]);
    expect(sliceProblems(r)).toMatch(/Slices 1 and 2 both change .*RunPage\.tsx.*parent and child/);
    expect(replyProblems(r, ['acme/web'], false, true)).not.toBeNull();
  });
  it('rejects slices of two branches that share a file', () => {
    const r = mk([t(1, 1, ['a.ts']), t(2, 2, [f]), t(3, 3, ['b.ts']), t(4, 4, [f])], [null, 1, null, 3]);
    expect(sliceProblems(r)).toMatch(/Slices 2 and 4/);
  });
  it('accepts parent and child that share a file', () => {
    const r = mk([t(1, 1, [f]), t(2, 2, [f]), t(3, 3, [f])], [null, 1, 2]);
    expect(sliceProblems(r)).toBeNull();
    expect(planResult(r, rs, true).slices!.map((s) => s.parentSeq)).toEqual([null, 1, 2]);
  });
  it('accepts siblings with distinct files, the same file in different repos, or no files', () => {
    expect(sliceProblems(mk([t(1, 1, [f]), t(2, 2, ['other.ts'])], [null, null]))).toBeNull();
    expect(sliceProblems(mk([t(1, 1, [f]), t(2, 2, [f], 'acme/api')], [null, null]))).toBeNull();
    expect(sliceProblems(mk([t(1, 1), t(2, 2)], [null, null]))).toBeNull();
  });
  it('carries each slice’s prdExcerpt into the plan', () => {
    const out = planResult(mk([t(1, 1), t(2, 2)], [null, 1]), rs, true);
    expect(out.slices!.map((s) => s.prdExcerpt)).toEqual(['part 1', 'part 2']);
  });
  it('ignores files and reason without slicing', () => {
    const raw = {
      tasks: [{ ...t(1, 1, [f]) }],
      slices: [{ seq: 1, title: 'S', reason: 'x' }],
    };
    const parsed = plannerReplySchema(false).parse(raw);
    expect(parsed.tasks[0]).not.toHaveProperty('files');
    expect(planResult(parsed, rs, false).slices).toBeUndefined();
  });
});

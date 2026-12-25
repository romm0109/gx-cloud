import { RunMetrics } from '@graph-execution-cloud/contracts';
import {
  agentCalls,
  decisions,
  escalations,
  questionBlocks,
  questions,
  runEvents,
  runMerges,
  runs,
  sliceRepos,
  slices,
  taskAttempts,
  taskDeps,
  tasks,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { ENGINE_GAPS, stepTimes } from './service.js';

let deps: TestDeps;
let app: FastifyInstance;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const MIN = 60_000;
const at = (min: number) => new Date(TEST_START_TIME.getTime() + min * MIN);

/**
 * A finished two-slice run owned by `userId`: slice 1 passed (task 1 merged after a resolved
 * conflict), slice 2 failed (task 2 not done after 2 attempts; task 3 dropped when its escalation
 * question expired).
 */
async function seedFinishedRun(userId: string) {
  const seeded = await seedRun(deps, { status: 'done' });
  const runId = seeded.run.id;
  await deps.db
    .update(runs)
    .set({ userId, createdAt: at(0), endedAt: at(45), endKind: 'none', slicePrs: true, prSize: 'bigger' })
    .where(eq(runs.id, runId));
  const moves: [string, string, number][] = [
    ['starting', 'setting_up', 1],
    ['setting_up', 'planning', 3],
    ['planning', 'running', 10],
    ['running', 'opening_prs', 40],
    ['opening_prs', 'done', 45],
  ];
  for (const [from, to, min] of moves)
    await deps.db
      .insert(runEvents)
      .values({ runId, type: 'run.status', data: { from, to }, createdAt: at(min) });

  const [s1] = await deps.db
    .insert(slices)
    .values({ runId, seq: 1, title: 'Cart', summary: 'c', state: 'passed' })
    .returning();
  const [s2] = await deps.db
    .insert(slices)
    .values({
      runId,
      seq: 2,
      title: 'Checkout',
      summary: 'k',
      state: 'failed',
      parentSliceId: s1!.id,
      failureReason: "Task 2 didn't finish.",
    })
    .returning();
  for (const [seq, to, min] of [
    [1, 'running', 10],
    [1, 'passed', 30],
    [2, 'running', 30],
    [2, 'failed', 38],
  ] as const)
    await deps.db.insert(runEvents).values({
      runId,
      type: 'slice.state',
      data: { sliceSeq: seq, from: 'pending', to },
      createdAt: at(min),
    });
  const files = [{ path: 'src/cart.ts', added: 12, deleted: 2 }];
  await deps.db.insert(sliceRepos).values([
    {
      sliceId: s1!.id,
      runRepoId: seeded.runRepo.id,
      headBranch: 'gx/r-s1',
      baseRef: 'main',
      prNumber: 7,
      prUrl: 'https://github.com/acme/api/pull/7',
      prState: 'ready',
      pushedSha: 'b'.repeat(40),
      publishState: 'published',
      diffFiles: files,
    },
    {
      sliceId: s2!.id,
      runRepoId: seeded.runRepo.id,
      headBranch: 'gx/r-s2',
      baseRef: 'gx/r-s1',
    },
  ]);

  const [t1, t2, t3] = await deps.db
    .insert(tasks)
    .values([
      { seq: 1, engineTaskId: 't1', sliceId: s1!.id, state: 'merged' as const, attempt: 1, startedAt: at(10), finishedAt: at(25), diffFiles: files, linesAdded: 12, linesDeleted: 2 },
      { seq: 2, engineTaskId: 't2', sliceId: s2!.id, state: 'not_done' as const, attempt: 2, startedAt: at(30), finishedAt: at(37), failureCause: 'still fails' },
      { seq: 3, engineTaskId: 't3', sliceId: s2!.id, state: 'dropped' as const, attempt: 1, finishedAt: at(36) },
    ].map((t) => ({
      ...t,
      runId,
      runRepoId: seeded.runRepo.id,
      title: `Task ${t.seq}`,
      spec: 's',
      provider: 'claude',
    })))
    .returning();
  await deps.db.insert(taskDeps).values({ taskId: t3!.id, dependsOnId: t2!.id });
  await deps.db.insert(taskAttempts).values([
    { runId, taskId: t1!.id, attempt: 1, startedAt: at(10), finishedAt: at(25), outcome: 'merged' },
    { runId, taskId: t2!.id, attempt: 1, startedAt: at(30), finishedAt: at(33), outcome: 'not_done', failureCause: 'tests fail', retryVerdict: 'likely_to_work' },
    { runId, taskId: t2!.id, attempt: 2, startedAt: at(34), finishedAt: at(37), outcome: 'not_done', failureCause: 'still fails' },
  ]);

  const [esc] = await deps.db
    .insert(escalations)
    .values({ runId, taskId: t3!.id, category: 'spec', reason: 'Which API?', evidence: [], status: 'dropped', createdAt: at(31), resolvedAt: at(36) })
    .returning();
  const [q] = await deps.db
    .insert(questions)
    .values({
      runId,
      kind: 'escalation',
      escalationId: esc!.id,
      prompt: 'Which API?',
      reason: 'The spec says both.',
      options: [
        { id: 'a', label: 'A', detail: '', recommended: true },
        { id: 'b', label: 'B', detail: '', recommended: false },
      ],
      recommendationReason: 'r',
      status: 'expired',
      expiresAt: at(35),
      createdAt: at(31),
    })
    .returning();
  await deps.db.insert(questionBlocks).values({ questionId: q!.id, taskId: t3!.id });
  await deps.db.insert(decisions).values({
    runId,
    escalationId: esc!.id,
    questionId: q!.id,
    decidedBy: 'arbiter',
    action: 'drop_tasks',
    summary: 'Dropped task 3',
    reasoning: 'No answer in 24 hours.',
    createdAt: at(36),
  });

  const call = (o: Partial<typeof agentCalls.$inferInsert>) => ({
    runId,
    callKey: `k${Math.random()}`,
    role: 'task' as const,
    source: 'engine' as const,
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    finishedAt: at(20),
    ...o,
  });
  await deps.db.insert(agentCalls).values([
    call({ role: 'planner', source: 'runner', model: 'claude-opus-5-5', inputTokens: 1000, outputTokens: 500, costUsd: 0.1, durationMs: 60_000 }),
    call({ taskId: t1!.id, sliceId: s1!.id, runRepoId: seeded.runRepo.id, inputTokens: 200, outputTokens: 100, cacheReadTokens: 5000, costUsd: 0.2, durationMs: 1000 }),
    call({ taskId: t1!.id, sliceId: s1!.id, role: 'merge_resolver', inputTokens: 10, outputTokens: 5, costUsd: 0.01 }),
    call({ taskId: t2!.id, sliceId: s2!.id, inputTokens: 300, outputTokens: 50, cacheWriteTokens: 40, ok: false }),
    call({ taskId: t2!.id, sliceId: s2!.id, inputTokens: 300, outputTokens: 50 }),
  ]);
  await deps.db.insert(runMerges).values({
    runId,
    taskId: t1!.id,
    sliceId: s1!.id,
    runRepoId: seeded.runRepo.id,
    mergeKey: 'engine:x:t1',
    kind: 'task_into_integration',
    conflicted: true,
    conflictedFiles: ['src/cart.ts'],
    outcome: 'resolved',
    resolverAttempts: 1,
    startedAt: at(24),
    finishedAt: at(25),
  });
  return { ...seeded, runId, apiId: toApiId('run', runId), t1: t1!, t2: t2!, t3: t3! };
}

async function getMetrics(apiId: string, headers: Record<string, string>) {
  return app.inject({ method: 'GET', url: `/api/v1/runs/${apiId}/metrics`, headers });
}

describe('GET /api/v1/runs/:runId/metrics', () => {
  it('returns the run’s time, tokens, slices, tasks, merges, decisions and outcome', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const r = await seedFinishedRun(userId);
    deps.clock.set(at(60));
    const res = await getMetrics(r.apiId, { cookie });
    expect(res.statusCode, res.body).toBe(200);
    // The documented shape, exactly.
    const m = RunMetrics.parse(res.json().metrics);

    expect(m).toMatchObject({
      schemaVersion: 1,
      runId: r.apiId,
      status: 'done',
      purged: false,
      planning: { slicePrs: true, prSize: 'bigger', taskApproval: false, sliceCount: 2, taskCount: 3 },
    });

    // Time: the wall clock, and each step from the run's status changes.
    expect(m.time.wallMs).toBe(45 * MIN);
    expect(m.time.steps.map((s) => [s.status, s.ms])).toEqual([
      ['starting', 1 * MIN],
      ['setting_up', 2 * MIN],
      ['planning', 7 * MIN],
      ['running', 30 * MIN],
      ['opening_prs', 5 * MIN],
    ]);
    expect(m.time.msByStatus.running).toBe(30 * MIN);

    // Tokens: per call, and summed for the run, per role, per model, per task and per slice.
    expect(m.tokens.calls).toHaveLength(5);
    expect(m.tokens.total).toEqual({
      calls: 5,
      inputTokens: 1810,
      outputTokens: 705,
      cacheReadTokens: 5000,
      cacheWriteTokens: 40,
      costUsd: 0.31,
      durationMs: 61_000,
    });
    expect(Object.keys(m.tokens.byRole)).toEqual(['merge_resolver', 'planner', 'task']);
    expect(m.tokens.byRole.task!.calls).toBe(3);
    expect(m.tokens.byModel['claude-opus-5-5']!.outputTokens).toBe(500);
    expect(m.tokens.calls[1]).toMatchObject({ role: 'task', taskSeq: 1, sliceSeq: 1, repo: r.runRepo.fullName });

    // Slices: their times, tasks, tokens and what each changed per repo.
    const [s1, s2] = m.slices;
    expect(s1).toMatchObject({ seq: 1, parentSeq: null, state: 'passed', ms: 20 * MIN, taskSeqs: [1] });
    expect(s1!.tokens.calls).toBe(2);
    expect(s1!.repos).toEqual([
      expect.objectContaining({
        prUrl: 'https://github.com/acme/api/pull/7',
        headSha: 'b'.repeat(40),
        files: [{ path: 'src/cart.ts', added: 12, deleted: 2 }],
      }),
    ]);
    expect(s2).toMatchObject({ seq: 2, parentSeq: 1, state: 'failed', ms: 8 * MIN, taskSeqs: [2, 3] });
    expect(s2!.repos[0]!.files).toBeNull();

    // Tasks: their attempts and tokens.
    const t2 = m.tasks.find((t) => t.seq === 2)!;
    expect(t2).toMatchObject({ state: 'not_done', attempt: 2, ms: 7 * MIN, sliceSeq: 2 });
    expect(t2.attempts.map((a) => [a.attempt, a.outcome, a.failureCause, a.ms])).toEqual([
      [1, 'not_done', 'tests fail', 3 * MIN],
      [2, 'not_done', 'still fails', 3 * MIN],
    ]);
    expect(t2.tokens.calls).toBe(2);
    expect(m.tasks.find((t) => t.seq === 3)!.dependsOn).toEqual([2]);

    // Merges.
    expect(m.merges).toEqual([
      expect.objectContaining({
        kind: 'task_into_integration',
        taskSeq: 1,
        sliceSeq: 1,
        conflicted: true,
        conflictedFiles: ['src/cart.ts'],
        outcome: 'resolved',
        resolverAttempts: 1,
      }),
    ]);

    // Arbitration: the expired question's decision is a time-out, the retry is gx's own.
    expect(m.arbitration.decisions).toEqual([
      expect.objectContaining({ decidedBy: 'timeout', action: 'drop_tasks', reasoning: 'No answer in 24 hours.' }),
    ]);
    expect(m.arbitration.questions[0]).toMatchObject({ status: 'expired', blocksTaskSeqs: [3] });
    expect(m.arbitration.escalations[0]).toMatchObject({ taskSeq: 3, category: 'spec', status: 'dropped' });
    expect(m.arbitration.retries).toEqual([
      { taskSeq: 2, attempt: 2, decidedBy: 'runner', reason: 'tests fail', at: at(34).toISOString() },
    ]);
    expect(m.arbitration.stops).toEqual([
      { kind: 'task_not_done', taskSeq: 2, sliceSeq: 2, decidedBy: 'runner', reason: 'still fails', at: at(37).toISOString() },
      { kind: 'task_dropped', taskSeq: 3, sliceSeq: 2, decidedBy: 'timeout', reason: 'No answer in 24 hours.', at: at(36).toISOString() },
      { kind: 'slice_failed', taskSeq: null, sliceSeq: 2, decidedBy: 'runner', reason: "Task 2 didn't finish.", at: at(38).toISOString() },
    ]);

    // Outcome.
    expect(m.outcome).toMatchObject({ status: 'done', endKind: 'none', refunded: false });
    expect(m.outcome.prs).toEqual([
      expect.objectContaining({ sliceSeq: 1, branch: 'gx/r-s1', prNumber: 7, headSha: 'b'.repeat(40), publishState: 'published' }),
      expect.objectContaining({ sliceSeq: 2, branch: 'gx/r-s2', prUrl: null }),
    ]);
    expect(m.gaps).toEqual([...ENGINE_GAPS]);
  });

  it('accepts the owner’s API key, and hides other users’ runs', async () => {
    const owner = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, owner.cookie);
    const r = await seedFinishedRun(owner.userId);
    const res = await getMetrics(r.apiId, { authorization: `Bearer ${key}` });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().metrics.runId).toBe(r.apiId);

    const other = await signUpAndLogIn(app, deps);
    const { key: otherKey } = await createApiKey(app, other.cookie);
    expect((await getMetrics(r.apiId, { cookie: other.cookie })).statusCode).toBe(404);
    const byKey = await getMetrics(r.apiId, { authorization: `Bearer ${otherKey}` });
    expect(byKey.statusCode).toBe(404);
    expect(byKey.json().error.code).toBe('run_not_found');
    expect((await getMetrics(r.apiId, {})).statusCode).toBe(401);
    expect(
      (await getMetrics(r.apiId, { authorization: 'Bearer gx_not_a_key' })).statusCode,
    ).toBe(401);
  });

  it('says what is missing on a run with no metrics, and on a purged one', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const seeded = await seedRun(deps);
    await deps.db.update(runs).set({ userId }).where(eq(runs.id, seeded.run.id));
    const apiId = toApiId('run', seeded.run.id);
    let m = RunMetrics.parse((await getMetrics(apiId, { cookie })).json().metrics);
    expect(m.tokens.total.calls).toBe(0);
    expect(m.tokens.total.costUsd).toBeNull();
    expect(m.gaps[0]).toMatch(/^No token usage was recorded/);
    // Still starting: its open step runs until now.
    expect(m.time.steps.at(-1)).toMatchObject({ status: 'starting', endedAt: null });

    await deps.db
      .update(runs)
      .set({ status: 'done', endedAt: at(1), purgedAt: at(2) })
      .where(eq(runs.id, seeded.run.id));
    m = RunMetrics.parse((await getMetrics(apiId, { cookie })).json().metrics);
    expect(m.purged).toBe(true);
    expect(m.gaps[0]).toMatch(/purged/);
  });
});

describe('MCP get_run_metrics', () => {
  it('returns the same metrics to the run’s owner, and run_not_found to anyone else', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { key } = await createApiKey(app, cookie);
    const r = await seedFinishedRun(userId);
    const res = await mcpCall(app, key, 'get_run_metrics', { runId: r.apiId });
    const m = RunMetrics.parse(res.result.structuredContent.metrics);
    expect(m.tokens.total.calls).toBe(5);
    expect(m.merges).toHaveLength(1);

    const other = await signUpAndLogIn(app, deps);
    const { key: otherKey } = await createApiKey(app, other.cookie);
    const denied = await mcpCall(app, otherKey, 'get_run_metrics', { runId: r.apiId });
    expect(denied.result.isError).toBe(true);
    expect(JSON.parse(denied.result.content[0].text).code).toBe('run_not_found');
  });
});

describe('stepTimes', () => {
  it('starts at the run’s creation and keeps the time a cancelled run spent before its resume', () => {
    const t = (min: number) => at(min);
    expect(
      stepTimes(
        { createdAt: t(0), status: 'running' },
        [
          { from: 'queued', to: 'starting', at: t(5) },
          { from: 'starting', to: 'cancelled', at: t(6) },
          { from: 'cancelled', to: 'starting', at: t(20) },
          { from: 'starting', to: 'running', at: t(21) },
        ],
        t(30),
      ).map((s) => [s.status, s.ms, s.endedAt === null]),
    ).toEqual([
      ['queued', 5 * MIN, false],
      ['starting', 1 * MIN, false],
      ['cancelled', 14 * MIN, false],
      ['starting', 1 * MIN, false],
      ['running', 9 * MIN, true],
    ]);
  });
});

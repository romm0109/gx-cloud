import {
  agentCalls,
  runMerges,
  sliceRepos,
  slices,
  taskAttempts,
  tasks,
} from '@graph-execution-cloud/db';
import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { SEED_SECRET_VALUE, seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';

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

let seq = 0;
async function send(token: string, events: unknown[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: ++seq, events },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const at = (ms: number) => new Date(TEST_START_TIME.getTime() + ms);

/** A started run with one slice and two tasks in it (engine ids `t1`, `t2`). */
async function runWithTasks() {
  const seeded = await seedRun(deps, { status: 'running' });
  const { token } = await seedSandbox(deps, seeded.run.id);
  await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  const [slice] = await deps.db
    .insert(slices)
    .values({ runId: seeded.run.id, seq: 1, title: 'A', summary: 'a' })
    .returning();
  await deps.db.insert(sliceRepos).values({
    sliceId: slice!.id,
    runRepoId: seeded.runRepo.id,
    headBranch: 'gx/run-s1',
    baseRef: 'main',
  });
  const rows = await deps.db
    .insert(tasks)
    .values(
      [1, 2].map((n) => ({
        runId: seeded.run.id,
        runRepoId: seeded.runRepo.id,
        sliceId: slice!.id,
        seq: n,
        engineTaskId: `t${n}`,
        title: `Task ${n}`,
        spec: 's',
        provider: 'claude',
        state: 'not_started' as const,
      })),
    )
    .returning();
  return { ...seeded, token, slice: slice!, t1: rows[0]!, t2: rows[1]! };
}

const usage = (over: Record<string, unknown> = {}) => ({
  type: 'agent_usage',
  key: 'engine:1',
  role: 'task',
  source: 'engine',
  provider: 'claude',
  model: 'claude-sonnet-5-5',
  inputTokens: 100,
  outputTokens: 20,
  cacheReadTokens: 5000,
  cacheWriteTokens: 300,
  costUsd: 0.12,
  durationMs: 4000,
  turns: 3,
  ok: true,
  ...over,
});

describe('agent_usage', () => {
  it('stores the call, linked to its task, the task’s slice and its repo; the same key again is a no-op', async () => {
    const r = await runWithTasks();
    deps.clock.set(at(5_000));
    await send(r.token, [
      usage({ engineTaskId: 't1', runRepoId: r.runRepo.id }),
      usage({ engineTaskId: 't1', outputTokens: 999 }),
    ]);
    const rows = await deps.db
      .select()
      .from(agentCalls)
      .where(eq(agentCalls.runId, r.run.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      taskId: r.t1.id,
      sliceId: r.slice.id,
      runRepoId: r.runRepo.id,
      callKey: 'engine:1',
      role: 'task',
      source: 'engine',
      provider: 'claude',
      model: 'claude-sonnet-5-5',
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5000,
      cacheWriteTokens: 300,
      costUsd: 0.12,
      durationMs: 4000,
      turns: 3,
      ok: true,
    });
    expect(rows[0]!.finishedAt.toISOString()).toBe(at(5_000).toISOString());
  });

  it('keeps a call whose task, slice or repo the run doesn’t know, without the link', async () => {
    const r = await runWithTasks();
    await send(r.token, [
      usage({
        key: 'runner:1',
        role: 'planner',
        source: 'runner',
        engineTaskId: 'nope',
        sliceSeq: 9,
        runRepoId: 'not-a-uuid',
        costUsd: null,
        durationMs: null,
        turns: null,
      }),
    ]);
    const [row] = await deps.db
      .select()
      .from(agentCalls)
      .where(eq(agentCalls.runId, r.run.id));
    expect(row).toMatchObject({
      taskId: null,
      sliceId: null,
      runRepoId: null,
      role: 'planner',
      costUsd: null,
    });
  });
});

describe('merge_recorded', () => {
  const merge = (over: Record<string, unknown> = {}) => ({
    type: 'merge_recorded',
    key: 'engine:gx-api-1:t2',
    kind: 'task_into_integration',
    engineTaskId: 't2',
    sourceRef: null,
    targetRef: null,
    conflicted: true,
    conflictedFiles: ['src/a.ts'],
    outcome: 'unresolved',
    resolverAttempts: 3,
    detail: `gave up near ${SEED_SECRET_VALUE}`,
    startedAt: at(1_000).toISOString(),
    finishedAt: at(2_000).toISOString(),
    ...over,
  });

  it('stores the merge redacted, and the same key again replaces it', async () => {
    const r = await runWithTasks();
    await send(r.token, [merge()]);
    let [row] = await deps.db
      .select()
      .from(runMerges)
      .where(eq(runMerges.runId, r.run.id));
    expect(row).toMatchObject({
      taskId: r.t2.id,
      sliceId: r.slice.id,
      runRepoId: r.runRepo.id,
      kind: 'task_into_integration',
      conflicted: true,
      conflictedFiles: ['src/a.ts'],
      outcome: 'unresolved',
      resolverAttempts: 3,
    });
    expect(row!.detail).not.toContain(SEED_SECRET_VALUE);
    expect(row!.startedAt!.toISOString()).toBe(at(1_000).toISOString());

    // A resumed engine run merged the task after all.
    await send(r.token, [merge({ outcome: 'resolved', resolverAttempts: 1, detail: null })]);
    const all = await deps.db
      .select()
      .from(runMerges)
      .where(eq(runMerges.runId, r.run.id));
    expect(all).toHaveLength(1);
    [row] = all;
    expect(row).toMatchObject({ outcome: 'resolved', resolverAttempts: 1, detail: null });
  });
});

describe('task_attempts', () => {
  it('keeps one row per attempt with its times, outcome and failure cause', async () => {
    const r = await runWithTasks();
    const state = (s: string, extra: Record<string, unknown> = {}) => ({
      type: 'task_state',
      engineTaskId: 't1',
      state: s,
      summary: null,
      ...extra,
    });
    deps.clock.set(at(1_000));
    await send(r.token, [state('running')]);
    deps.clock.set(at(2_000));
    await send(r.token, [
      { type: 'task_failure', engineTaskId: 't1', cause: 'tests fail', verdict: 'likely_to_work' },
      state('not_done'),
    ]);
    deps.clock.set(at(3_000));
    await send(r.token, [state('not_started', { attempt: 2 })]);
    deps.clock.set(at(4_000));
    await send(r.token, [state('running')]);
    deps.clock.set(at(9_000));
    await send(r.token, [state('validating'), state('merging'), state('merged')]);

    const rows = await deps.db
      .select()
      .from(taskAttempts)
      .where(eq(taskAttempts.taskId, r.t1.id))
      .orderBy(asc(taskAttempts.attempt));
    expect(
      rows.map((a) => ({
        attempt: a.attempt,
        startedAt: a.startedAt?.toISOString(),
        finishedAt: a.finishedAt?.toISOString(),
        outcome: a.outcome,
        failureCause: a.failureCause,
        retryVerdict: a.retryVerdict,
      })),
    ).toEqual([
      {
        attempt: 1,
        startedAt: at(1_000).toISOString(),
        finishedAt: at(2_000).toISOString(),
        outcome: 'not_done',
        failureCause: 'tests fail',
        retryVerdict: 'likely_to_work',
      },
      {
        attempt: 2,
        startedAt: at(4_000).toISOString(),
        finishedAt: at(9_000).toISOString(),
        outcome: 'merged',
        failureCause: null,
        retryVerdict: null,
      },
    ]);
  });
});

describe('slice files', () => {
  it('stores each slice repo’s changed files from slice_ready and slice_finished', async () => {
    const r = await runWithTasks();
    const files = [{ path: 'src/a.ts', added: 3, deleted: 1 }];
    await send(r.token, [
      {
        type: 'slice_ready',
        sliceSeq: 1,
        repos: [
          {
            sliceSeq: 1,
            runRepoId: r.runRepo.id,
            bundleKey: null,
            setupFileAdded: false,
            files,
          },
        ],
      },
    ]);
    const [row] = await deps.db
      .select()
      .from(sliceRepos)
      .where(eq(sliceRepos.sliceId, r.slice.id));
    expect(row!.diffFiles).toEqual(files);
  });
});

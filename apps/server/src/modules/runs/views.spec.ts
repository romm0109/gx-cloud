import {
  decisions,
  escalations,
  githubConnections,
  questionBlocks,
  questions,
  repos,
  runRepos,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  taskDeps,
  tasks,
  withTx,
} from '@graph-execution-cloud/db';
import { fromApiId, toApiId } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { buildReviewersFile } from '../repos/reviewers-file.js';
import { endRun, runReviewers } from './service.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 15_000;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

async function setup() {
  const id = ++n;
  const gh = { id, login: `octo-${id}`, token: `gho_views_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const owner = `acme-${id}`;
  const api = await deps.fakes.github.addRepo({
    owner,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const { key } = await createApiKey(app, cookie);
  const { ciphertext, keyVersion } = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext,
    encryptionKeyVersion: keyVersion,
    scopes: ['repo', 'read:org'],
  });
  await deps.db.insert(repos).values({
    userId,
    githubRepoId: api.id,
    fullName: api.fullName,
    isPrivate: true,
  });
  return { cookie, userId, key, repo: api.fullName };
}

type U = Awaited<ReturnType<typeof setup>>;

async function startRun(u: U, prd = '# Feature\n') {
  const res = await mcpCall(app, u.key, 'start_run', {
    prd,
    repos: [{ fullName: u.repo }],
    accessMode: 'subscription',
  });
  expect(res.error).toBeUndefined();
  return res.result.structuredContent.run.id as string;
}

const get = (u: U, url: string) =>
  app.inject({ method: 'GET', url, headers: { cookie: u.cookie } });

/** A finished run, then an active run with 3 tasks, an escalation question blocking task 3. */
async function seed(u: U) {
  const doneId = await startRun(u, '# Old one\n');
  await deps.db
    .update(runs)
    .set({ status: 'opening_prs' })
    .where(eq(runs.id, fromApiId('run', doneId)));
  await withTx(deps.db, (tx) =>
    endRun(tx, deps, fromApiId('run', doneId), {
      status: 'done',
      endReason: null,
      endDetail: 'All merged.',
    }),
  );
  const activeId = await startRun(u, '# New one\n');
  const runId = fromApiId('run', activeId);
  await deps.db
    .update(runs)
    .set({ status: 'running' })
    .where(eq(runs.id, runId));
  const [rr] = await deps.db
    .select()
    .from(runRepos)
    .where(eq(runRepos.runId, runId));
  const base = { runId, runRepoId: rr!.id, spec: 's', provider: 'claude' };
  const [t1, t2, t3] = await deps.db
    .insert(tasks)
    .values([
      {
        ...base,
        seq: 1,
        engineTaskId: 'a',
        title: 'One',
        state: 'merged' as const,
      },
      {
        ...base,
        seq: 2,
        engineTaskId: 'b',
        title: 'Two',
        state: 'escalated' as const,
      },
      {
        ...base,
        seq: 3,
        engineTaskId: 'c',
        title: 'Three',
        activity: 'Reading files',
        step: 'Coding',
      },
    ])
    .returning();
  await deps.db.insert(taskDeps).values([
    { taskId: t2!.id, dependsOnId: t1!.id },
    { taskId: t3!.id, dependsOnId: t2!.id },
  ]);
  const [esc] = await deps.db
    .insert(escalations)
    .values({
      runId,
      taskId: t2!.id,
      category: 'spec',
      reason: 'unclear',
      status: 'asked_user',
    })
    .returning();
  const [q] = await deps.db
    .insert(questions)
    .values({
      runId,
      kind: 'escalation',
      escalationId: esc!.id,
      prompt: 'Which?',
      reason: 'r',
      options: [{ id: 'a' }, { id: 'b' }],
      recommendationReason: 'x',
      expiresAt: new Date(deps.clock.now().getTime() + 3600_000),
    })
    .returning();
  await deps.db
    .insert(questionBlocks)
    .values({ questionId: q!.id, taskId: t3!.id });
  await deps.db.insert(decisions).values({
    runId,
    escalationId: esc!.id,
    decidedBy: 'arbiter',
    action: 'assumption',
    summary: 'Assumed X',
    reasoning: 'Because',
  });
  return { doneId, activeId, questionId: q!.id };
}

describe('run views', () => {
  it('lists the user’s runs with derived fields and filters', async () => {
    const u = await setup();
    const other = await setup();
    await startRun(other);
    const { doneId, activeId } = await seed(u);

    const all = await get(u, '/api/v1/runs');
    expect(all.statusCode).toBe(200);
    expect(all.json().runs.map((r: { id: string }) => r.id)).toEqual([
      activeId,
      doneId,
    ]);
    expect(all.json().runs[0]).toMatchObject({
      title: 'New one',
      status: 'running',
      tasksDone: 1,
      tasksTotal: 3,
      needsInput: true,
      paused: true,
      compute: {
        usedMs: 0,
        counting: false,
      },
      url: `http://app.test/runs/${activeId}`,
    });
    expect(all.json().runs[1]).toMatchObject({
      status: 'done',
      needsInput: false,
      paused: false,
      endDetail: 'All merged.',
    });

    const ids = async (filter: string) =>
      (await get(u, `/api/v1/runs?filter=${filter}`))
        .json()
        .runs.map((r: { id: string }) => r.id);
    expect(await ids('needs')).toEqual([activeId]);
    expect(await ids('active')).toEqual([activeId]);
    expect(await ids('finished')).toEqual([doneId]);
    expect((await get(u, '/api/v1/runs?filter=bogus')).statusCode).toBe(400);
  });

  it('returns the run detail with tasks, blocks and decisions', async () => {
    const u = await setup();
    const { activeId, questionId } = await seed(u);
    const res = await get(u, `/api/v1/runs/${activeId}`);
    expect(res.statusCode).toBe(200);
    const run = res.json().run;
    expect(run).toMatchObject({
      id: activeId,
      autonomy: 'ask',
      taskApproval: false,
      accessMode: 'subscription',
      branch: `gx/${activeId}`,
      openQuestionIds: [toApiId('q', questionId)],
    });
    expect(
      run.tasks.map(
        (t: {
          seq: number;
          blocked: boolean;
          waitingOnSeq: number | null;
          deps: number[];
        }) => [t.seq, t.blocked, t.waitingOnSeq, t.deps],
      ),
    ).toEqual([
      [1, false, null, []],
      [2, false, null, [1]],
      [3, true, 2, [2]],
    ]);
    expect(run.tasks[2]).toMatchObject({
      title: 'Three',
      repo: u.repo,
      state: 'not_started',
      activity: 'Reading files',
      step: 'Coding',
    });
    expect(run.decisions).toEqual([
      // Oldest first: the escalation, then the decision recorded after it.
      expect.objectContaining({
        taskSeq: 2,
        by: 'open',
        decidedBy: null,
        question: 'unclear',
        outcome: 'Waiting for your answer',
      }),
      expect.objectContaining({
        taskSeq: 2,
        by: 'arbiter',
        decidedBy: 'arbiter',
        action: 'assumption',
        question: 'unclear',
        outcome: 'Assumed X',
        summary: 'Assumed X',
      }),
    ]);
  });

  it('a task that a stop cut off reads as not done once the run ended, and keeps its row', async () => {
    const u = await setup();
    const { activeId } = await seed(u);
    const runId = fromApiId('run', activeId);
    await deps.db
      .update(tasks)
      .set({ state: 'running', activity: 'Coding' })
      .where(and(eq(tasks.runId, runId), eq(tasks.seq, 2)));
    const view = async () =>
      (await get(u, `/api/v1/runs/${activeId}`)).json().run;
    expect((await view()).tasks[1]).toMatchObject({ state: 'running', activity: 'Coding' });

    await withTx(deps.db, (tx) =>
      endRun(tx, deps, runId, { status: 'cancelled', endReason: 'out_of_hours' }),
    );
    const run = await view();
    expect(run.tasks.map((t: { state: string }) => t.state)).toEqual([
      'merged',
      'not_done',
      'not_started',
    ]);
    expect(run.tasks[1]).toMatchObject({
      activity: null,
      finishedAt: run.endedAt,
      failureCause: 'The run stopped before this task was done.',
    });
    expect(run.end.notDone).toEqual([2]);
    // The saved task is as it was: a resume starts from it.
    const [row] = await deps.db
      .select({ state: tasks.state })
      .from(tasks)
      .where(and(eq(tasks.runId, runId), eq(tasks.seq, 2)));
    expect(row!.state).toBe('running');
  });

  it('reports one PR and branch per non-skipped slice per repo', async () => {
    // Before planning: no slices yet, one branch per repo.
    const plain = await setup();
    const plainId = await startRun(plain);
    const plainRun = (await get(plain, `/api/v1/runs/${plainId}`)).json().run;
    expect(plainRun.repos[0].headBranch).toBe(`gx/${plainId}`);
    expect(plainRun.repos[0].sliceBranches ?? null).toBeNull();
    expect(plainRun.prs[0].sliceSeq ?? null).toBeNull();

    const u = await setup();
    const apiId = await startRun(u);
    const runId = fromApiId('run', apiId);
    const [rr] = await deps.db
      .select()
      .from(runRepos)
      .where(eq(runRepos.runId, runId));
    const [rr2] = await deps.db
      .insert(runRepos)
      .values({
        runId,
        repoId: rr!.repoId,
        githubRepoId: rr!.githubRepoId + 1,
        fullName: 'acme/web',
        position: 1,
        baseBranch: rr!.baseBranch,
        baseSha: rr!.baseSha,
        headBranch: rr!.headBranch,
      })
      .returning();
    const [s1, s2, s3] = await deps.db
      .insert(slices)
      .values([
        { runId, seq: 1, title: 'A', summary: 'a', state: 'passed' as const },
        { runId, seq: 2, title: 'B', summary: 'b', state: 'skipped' as const },
        { runId, seq: 3, title: 'C', summary: 'c', state: 'running' as const },
      ])
      .returning();
    const head = (seq: number) => `gx/${apiId}-s${seq}`;
    const row = (sliceId: string, runRepoId: string, seq: number) => ({
      sliceId,
      runRepoId,
      headBranch: head(seq),
      baseRef: 'main',
    });
    await deps.db.insert(sliceRepos).values([
      // Inserted out of repo order: the view orders by the run's repo position.
      { ...row(s1!.id, rr2!.id, 1), prNumber: 8, prUrl: 'https://x/8', prState: 'ready' as const },
      { ...row(s1!.id, rr!.id, 1), prNumber: 7, prUrl: 'https://x/7', prState: 'draft' as const },
      row(s2!.id, rr!.id, 2),
      row(s3!.id, rr!.id, 3),
    ]);

    const run = (await get(u, `/api/v1/runs/${apiId}`)).json().run;
    const status = await mcpCall(app, u.key, 'get_run_status', { runId: apiId });
    const agent = status.result.structuredContent.run;
    for (const r of [run, agent]) {
      expect(
        r.prs.map((p: { repo: string; sliceSeq: number; headBranch: string }) => [
          p.repo,
          p.sliceSeq,
          p.headBranch,
        ]),
      ).toEqual([
        [rr!.fullName, 1, head(1)],
        ['acme/web', 1, head(1)],
        [rr!.fullName, 3, head(3)],
      ]);
      expect(r.prs[0]).toMatchObject({ number: 7, url: 'https://x/7', state: 'draft' });
      expect(r.prs[2]).toMatchObject({ number: null, url: null, state: 'pending' });
      expect(r.repos[0].headBranch).toBeNull();
      expect(r.repos[0].sliceBranches).toEqual([
        { sliceSeq: 1, headBranch: head(1) },
        { sliceSeq: 3, headBranch: head(3) },
      ]);
      expect(r.repos[1].sliceBranches).toEqual([
        { sliceSeq: 1, headBranch: head(1) },
      ]);
    }

    // Once it ended, the agent's message links every PR of every slice.
    await deps.db
      .update(runs)
      .set({ status: 'done', endedAt: deps.clock.now() })
      .where(eq(runs.id, runId));
    const ended = await mcpCall(app, u.key, 'get_run_status', { runId: apiId });
    expect(ended.result.structuredContent.run.message).toBe(
      'The run ended. Pull requests: https://x/7, https://x/8.',
    );
  });

  it('has no slices before planning, and the slice forest with PRs on a sliced one', async () => {
    // Before planning: no slices yet, one branch per repo.
    const plain = await setup();
    const plainId = await startRun(plain);
    const plainRun = (await get(plain, `/api/v1/runs/${plainId}`)).json().run;
    expect(plainRun.slices).toBeNull();
    const plainStatus = await mcpCall(app, plain.key, 'get_run_status', {
      runId: plainId,
    });
    expect(plainStatus.result.structuredContent.run.slices).toBeNull();

    const u = await setup();
    const apiId = await startRun(u);
    const runId = fromApiId('run', apiId);
    await deps.db.update(runs).set({ status: 'running' }).where(eq(runs.id, runId));
    const [rr] = await deps.db
      .select()
      .from(runRepos)
      .where(eq(runRepos.runId, runId));
    const [s1, s2] = await deps.db
      .insert(slices)
      .values([
        { runId, seq: 1, title: 'Store items', summary: 'Saved.', state: 'passed' as const },
        { runId, seq: 2, title: 'Export', summary: 'CSV.', state: 'failed' as const },
      ])
      .returning();
    const [s3] = await deps.db
      .insert(slices)
      .values({
        runId,
        seq: 3,
        title: 'Items page',
        summary: 'Lists them.',
        parentSliceId: s1!.id,
        state: 'skipped' as const,
      })
      .returning();
    const graph = { nodes: [{ id: 'validate', title: 'Validate', status: 'done' }], edges: [] };
    const demo = {
      status: 'recorded' as const,
      reason: null,
      detail: null,
      manifestKey: 'm',
      plan: 'Shows items.',
      videos: [],
      gifKey: null,
      api: [],
      cli: [],
      mocked: [],
      problems: [],
    };
    await deps.db.update(slices).set({ demo }).where(eq(slices.id, s1!.id));
    const head = (seq: number) => `gx/${apiId}-s${seq}`;
    await deps.db.insert(sliceRepos).values([
      {
        sliceId: s1!.id,
        runRepoId: rr!.id,
        headBranch: head(1),
        baseRef: 'main',
        prNumber: 41,
        prUrl: 'https://github.com/acme/api/pull/41',
        prState: 'ready' as const,
        engineGraph: graph as never,
      },
      {
        sliceId: s2!.id,
        runRepoId: rr!.id,
        headBranch: head(2),
        baseRef: 'main',
        prNumber: 42,
        prUrl: 'https://github.com/acme/api/pull/42',
        prState: 'draft' as const,
        notDoneReason: 'A test case failed.',
      },
      {
        sliceId: s3!.id,
        runRepoId: rr!.id,
        headBranch: head(3),
        baseRef: head(1),
        notDoneReason: "Slice 1 didn't finish.",
      },
    ]);
    const base = { runId, runRepoId: rr!.id, spec: 's', provider: 'claude' };
    await deps.db.insert(tasks).values([
      { ...base, seq: 1, engineTaskId: 'a', title: 'A', sliceId: s1!.id },
      { ...base, seq: 2, engineTaskId: 'b', title: 'B', sliceId: s2!.id },
      { ...base, seq: 3, engineTaskId: 'c', title: 'C', sliceId: s1!.id },
      { ...base, seq: 4, engineTaskId: 'd', title: 'D', sliceId: s3!.id },
    ]);

    const run = (await get(u, `/api/v1/runs/${apiId}`)).json().run;
    expect(run.slices).toEqual([
      {
        seq: 1,
        title: 'Store items',
        summary: 'Saved.',
        parentSeq: null,
        state: 'passed',
        failureReason: null,
        tasks: [1, 3],
        prs: [
          {
            repo: u.repo,
            number: 41,
            url: 'https://github.com/acme/api/pull/41',
            state: 'ready',
            publishState: null,
            publishError: null,
          },
        ],
        demo,
        waitingForSandbox: false,
        engineGraphs: [
          {
            repo: u.repo,
            graph,
            reviewers: [
              { id: 'code', nodeId: '@reviewer', name: 'Code review', block: 'block' },
              { id: 'tester', nodeId: '@tester', name: 'Live test', block: 'block' },
            ],
            reviewResults: null,
          },
        ],
      },
      {
        seq: 2,
        title: 'Export',
        summary: 'CSV.',
        parentSeq: null,
        state: 'failed',
        reason: 'A test case failed.',
        failureReason: null,
        tasks: [2],
        prs: [
          {
            repo: u.repo,
            number: 42,
            url: 'https://github.com/acme/api/pull/42',
            state: 'draft',
            publishState: null,
            publishError: null,
          },
        ],
        demo: null,
        waitingForSandbox: false,
        engineGraphs: [],
      },
      {
        seq: 3,
        title: 'Items page',
        summary: 'Lists them.',
        parentSeq: 1,
        state: 'skipped',
        reason: "Slice 1 didn't finish.",
        failureReason: null,
        tasks: [4],
        prs: [
          {
            repo: u.repo,
            number: null,
            url: null,
            state: null,
            publishState: null,
            publishError: null,
          },
        ],
        demo: null,
        waitingForSandbox: false,
        engineGraphs: [],
      },
    ]);

    const status = await mcpCall(app, u.key, 'get_run_status', { runId: apiId });
    expect(status.result.structuredContent.run.slices).toEqual(
      run.slices.map(
        ({ seq, title, summary, parentSeq, state, prs }: Record<string, unknown>) => ({
          seq,
          title,
          summary,
          parentSeq,
          state,
          prs,
          publishState: null,
          sandbox: null,
        }),
      ),
    );
    expect(
      status.result.structuredContent.run.slices.flatMap(
        (s: { prs: { url: string | null }[] }) => s.prs.map((p) => p.url),
      ),
    ).toEqual([
      'https://github.com/acme/api/pull/41',
      'https://github.com/acme/api/pull/42',
      null,
    ]);
  });

  it('get_run_status gives statusLabel, end kind and cause, per-slice sandbox and publishState, baselineFailures and compute', async () => {
    const u = await setup();
    const apiId = await startRun(u);
    const runId = fromApiId('run', apiId);
    await deps.db
      .update(runs)
      .set({ status: 'opening_prs' })
      .where(eq(runs.id, runId));
    const [rr] = await deps.db
      .select()
      .from(runRepos)
      .where(eq(runRepos.runId, runId));
    await deps.db
      .update(runRepos)
      .set({ baselineFailures: [{ name: 'auth.spec', secrets: [] }] })
      .where(eq(runRepos.id, rr!.id));
    const [s1, s2] = await deps.db
      .insert(slices)
      .values([
        { runId, seq: 1, title: 'A', summary: 'a', state: 'passed' as const },
        { runId, seq: 2, title: 'B', summary: 'b', state: 'passed' as const },
      ])
      .returning();
    const row = (sliceId: string, seq: number) => ({
      sliceId,
      runRepoId: rr!.id,
      headBranch: `gx/${apiId}-s${seq}`,
      baseRef: 'main',
    });
    await deps.db.insert(sliceRepos).values([
      { ...row(s1!.id, 1), publishState: 'published' as const },
      { ...row(s2!.id, 2), publishState: 'retrying' as const },
    ]);
    const sandbox = (
      over: Partial<typeof sandboxes.$inferInsert> & { generation: number },
    ) => ({
      runId,
      runTokenHash: Buffer.from(`tok-${over.generation}-${over.job}-${over.sliceId}`),
      ...over,
    });
    // The main sandbox's row came with `start_run` (its request was granted).
    await deps.db
      .update(sandboxes)
      .set({ status: 'running' })
      .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'main')));
    await deps.db.insert(sandboxes).values([
      sandbox({
        generation: 1,
        job: 'slice',
        sliceId: s2!.id,
        status: 'running',
        restarts: 1,
      }),
      // Newer but lost: the live one is reported.
      sandbox({
        generation: 2,
        job: 'slice',
        sliceId: s2!.id,
        status: 'lost',
        createdAt: new Date(Date.now() + 60_000),
      }),
    ]);

    const status = await mcpCall(app, u.key, 'get_run_status', { runId: apiId });
    const agent = status.result.structuredContent.run;
    expect(agent.status).toBe('opening_prs');
    expect(agent.statusLabel).toBe('Opening PRs');
    expect(agent.compute).toEqual({ usedMs: expect.any(Number), counting: expect.any(Boolean), limitMs: expect.any(Number) });
    expect(agent.baselineFailures).toEqual([
      { repo: u.repo, tests: ['auth.spec'] },
    ]);
    expect(
      agent.slices.map((x: Record<string, unknown>) => [
        x.seq,
        x.publishState,
        x.sandbox,
      ]),
    ).toEqual([
      [1, 'published', null],
      [2, 'retrying', { job: 'slice', state: 'running', restarts: 1 }],
    ]);
    // Only the live sandboxes: the lost one is left out.
    expect(agent.sandboxes).toEqual([
      { job: 'main', sliceSeq: null, state: 'running' },
      { job: 'slice', sliceSeq: 2, state: 'running' },
    ]);
    // Slice 2 is retrying (GitHub having trouble).
    expect(agent.publishing).toEqual({ blocked: false, holdUntil: null, reason: null, repo: null, retrying: true });
    expect(agent.tasks.every((t: object) => !('retryVerdict' in t))).toBe(true);
    expect(agent.end).toBeNull();

    // Ended: `end` carries the kind and the cause.
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, runId, {
        status: 'failed',
        endReason: null,
        endDetail: 'Failed: this was our fault.',
        patch: { endKind: 'ours', endCause: 'opening_prs_deadline' },
      }),
    );
    const ended = (
      await mcpCall(app, u.key, 'get_run_status', { runId: apiId })
    ).result.structuredContent.run;
    expect(ended.statusLabel).toBe('Failed');
    expect(ended.end).toMatchObject({
      status: 'failed',
      kind: 'ours',
      cause: 'opening_prs_deadline',
      detail: 'Failed: this was our fault.',
    });
  });

  it('gives aiResetsAt on the detail and in get_run_status', async () => {
    const u = await setup();
    const apiId = await startRun(u);
    const runId = fromApiId('run', apiId);
    const before = (await get(u, `/api/v1/runs/${apiId}`)).json().run;
    expect(before.aiResetsAt).toBeNull();
    const first = await mcpCall(app, u.key, 'get_run_status', { runId: apiId });
    expect(first.result.structuredContent.run.aiResetsAt).toBeNull();

    const at = new Date('2026-11-19T15:00:00.000Z');
    await deps.db
      .update(runs)
      .set({ aiResetsAt: at })
      .where(eq(runs.id, runId));
    const detail = (await get(u, `/api/v1/runs/${apiId}`)).json().run;
    expect(detail.aiResetsAt).toBe(at.toISOString());
    const status = await mcpCall(app, u.key, 'get_run_status', { runId: apiId });
    expect(status.result.structuredContent.run.aiResetsAt).toBe(at.toISOString());
  });

  it('get_run_status says the run waits for the AI provider, with the reset when known', async () => {
    const u = await setup();
    const apiId = await startRun(u);
    const runId = fromApiId('run', apiId);
    const message = async () =>
      (await mcpCall(app, u.key, 'get_run_status', { runId: apiId })).result.structuredContent.run
        .message;
    await deps.db
      .update(runs)
      .set({ status: 'running', waitingForAiSince: deps.clock.now() })
      .where(eq(runs.id, runId));
    expect(await message()).toBe('Waiting for the AI provider');

    const at = new Date('2026-11-19T15:00:00.000Z');
    await deps.db.update(runs).set({ aiResetsAt: at }).where(eq(runs.id, runId));
    expect(await message()).toBe(
      'Waiting for the AI provider, usage resets at 2026-11-19T15:00:00.000Z',
    );

    // Not waiting: the usual message, whatever the reset time.
    await deps.db.update(runs).set({ waitingForAiSince: null }).where(eq(runs.id, runId));
    expect(await message()).not.toContain('Waiting for the AI provider');
  });

  it('404s for another user’s run or a bad id', async () => {
    const u = await setup();
    const other = await setup();
    const otherRun = await startRun(other);
    for (const id of [otherRun, 'run_nope']) {
      const res = await get(u, `/api/v1/runs/${id}`);
      expect(res.statusCode).toBe(404);
      expect(res.json().error).toEqual({
        code: 'run_not_found',
        message: `Run ${id} doesn't exist or belongs to another account.`,
      });
    }
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/runs' })).statusCode,
    ).toBe(401);
  });

  it('get_run_status and list_runs give the coding agent the same data', async () => {
    const u = await setup();
    const { activeId, doneId } = await seed(u);
    const status = await mcpCall(app, u.key, 'get_run_status', {
      runId: activeId,
    });
    expect(status.result.structuredContent.run).toMatchObject({
      id: activeId,
      phase: 'Running',
      needsInput: true,
      signInUrl: null,
      openQuestions: [
        expect.objectContaining({
          kind: 'escalation',
          taskSeq: 2,
          options: [
            expect.objectContaining({ id: 'a' }),
            expect.objectContaining({ id: 'b' }),
          ],
        }),
      ],
      message: expect.stringMatching(
        new RegExp(
          `^1 question needs an answer\\. Answer with answer_questions, or open http://app\\.test/runs/${activeId}/questions/q_[0-9a-f]+\\.$`,
        ),
      ),
    });
    const done = await mcpCall(app, u.key, 'get_run_status', { runId: doneId });
    expect(done.result.structuredContent.run).toMatchObject({
      phase: 'Done',
      message: 'All merged.',
    });

    const other = await setup();
    const denied = await mcpCall(app, other.key, 'get_run_status', {
      runId: activeId,
    });
    expect(denied.error?.code).toBe('run_not_found');

    const list = await mcpCall(app, u.key, 'list_runs', { filter: 'finished' });
    expect(
      list.result.structuredContent.runs.map((r: { id: string }) => r.id),
    ).toEqual([doneId]);
    const one = await mcpCall(app, u.key, 'list_runs', { limit: 1 });
    expect(one.result.structuredContent.runs).toHaveLength(1);
  });

  describe('reviewers and review results', () => {
    const result = (id: string, summary: string) => ({
      id,
      name: id,
      block: 'block' as const,
      status: 'reviewed' as const,
      summary,
      findings: [],
    });
    const BUILTINS = [
      { id: 'code', nodeId: '@reviewer', name: 'Code review', block: 'block' },
      { id: 'tester', nodeId: '@tester', name: 'Live test', block: 'block' },
    ];

    async function runWith(u: U, patch: Partial<typeof runRepos.$inferInsert>) {
      const apiId = await startRun(u);
      const runId = fromApiId('run', apiId);
      await deps.db
        .update(runs)
        .set({ status: 'running' })
        .where(eq(runs.id, runId));
      await deps.db.update(runRepos).set(patch).where(eq(runRepos.runId, runId));
      const [rr] = await deps.db
        .select()
        .from(runRepos)
        .where(eq(runRepos.runId, runId));
      return { apiId, runId, rr: rr! };
    }

    it('gives the built-ins and the settings path when the snapshot is null', async () => {
      const u = await setup();
      const { apiId } = await runWith(u, { reviewers: null });
      const repo = (await get(u, `/api/v1/runs/${apiId}`)).json().run.repos[0];
      expect(repo.reviewers).toEqual(BUILTINS);
      expect(repo.reviewResults).toBeNull();
      expect(repo.repoSettingsPath).toBe(`/settings/repos/${u.repo}`);
    });

    it('lists the snapshot reviewers in file order, with advice for blockAt never', async () => {
      const u = await setup();
      const file = buildReviewersFile([
        { reviewerId: 'code', name: 'x', instructions: '', enabled: true, block: 'block', files: [], repoFile: 'REVIEW.md', createdAt: new Date(1) },
        { reviewerId: 'tester', name: 'x', instructions: '', enabled: true, block: 'block', files: [], repoFile: 'TESTING.md', createdAt: new Date(2) },
        { reviewerId: 'security', name: 'Security', instructions: 'i', enabled: true, block: 'advice', files: [], repoFile: 'SECURITY.md', createdAt: new Date(3) },
      ] as never);
      const { apiId } = await runWith(u, { reviewers: file });
      const repo = (await get(u, `/api/v1/runs/${apiId}`)).json().run.repos[0];
      expect(repo.reviewers).toHaveLength(3);
      expect(repo.reviewers[2]).toEqual({
        id: 'security',
        nodeId: '@security',
        name: 'Security',
        block: 'advice',
      });
    });

    it('falls back to the built-ins for an unreadable snapshot', async () => {
      const u = await setup();
      const { apiId } = await runWith(u, { reviewers: { foo: 1 } });
      const repo = (await get(u, `/api/v1/runs/${apiId}`)).json().run.repos[0];
      expect(repo.reviewers).toEqual(BUILTINS);
    });

    it('sends review results on the detail, but not on the runs list', async () => {
      const u = await setup();
      const results = [result('code', 'Fine.')];
      const { apiId } = await runWith(u, {
        reviewers: { reviewers: [{ id: 'code', name: 'Code review', blockAt: 'major' }] },
        reviewResults: results,
      });
      const detail = (await get(u, `/api/v1/runs/${apiId}`)).json().run.repos[0];
      expect(detail.reviewResults).toEqual(results);
      const list = (await get(u, '/api/v1/runs')).json();
      const item = (list.items ?? list.runs).find((r: { id: string }) => r.id === apiId);
      expect(item.repos[0].reviewers).toEqual([]);
      expect(item.repos[0].reviewResults).toBeNull();
      expect(item.repos[0].repoSettingsPath).toBe(`/settings/repos/${u.repo}`);
    });

    it('gives each slice its own results on a multi-slice run, and the one slice’s on a one-slice run', async () => {
      const graph = { nodes: [{ id: 'validate', title: 'Validate', status: 'done' }], edges: [] };
      const multi = await setup();
      const m = await runWith(multi, { reviewers: null, reviewResults: [result('code', 'run')] });
      const [a, b] = await deps.db
        .insert(slices)
        .values([
          { runId: m.runId, seq: 1, title: 'A', summary: 'a', state: 'passed' as const },
          { runId: m.runId, seq: 2, title: 'B', summary: 'b', state: 'passed' as const },
        ])
        .returning();
      await deps.db.insert(sliceRepos).values([
        { sliceId: a!.id, runRepoId: m.rr.id, headBranch: 'h1', baseRef: 'main', engineGraph: graph as never, reviewResults: [result('code', 'one')] },
        { sliceId: b!.id, runRepoId: m.rr.id, headBranch: 'h2', baseRef: 'main', engineGraph: graph as never, reviewResults: [result('code', 'two')] },
      ]);
      const mrun = (await get(multi, `/api/v1/runs/${m.apiId}`)).json().run;
      expect(
        mrun.slices.map((x: { engineGraphs: Array<{ reviewers: unknown; reviewResults: Array<{ summary: string }> }> }) => [
          x.engineGraphs[0]!.reviewResults[0]!.summary,
          x.engineGraphs[0]!.reviewers,
        ]),
      ).toEqual([
        ['one', BUILTINS],
        ['two', BUILTINS],
      ]);

      const single = await setup();
      const o = await runWith(single, { reviewers: null, reviewResults: [result('code', 'run')] });
      const [only] = await deps.db
        .insert(slices)
        .values({ runId: o.runId, seq: 1, title: 'Only', summary: 'o', state: 'passed' as const })
        .returning();
      await deps.db.insert(sliceRepos).values({
        sliceId: only!.id,
        runRepoId: o.rr.id,
        headBranch: 'h',
        baseRef: 'main',
        engineGraph: graph as never,
        reviewResults: [result('code', 'slice')],
      });
      const orun = (await get(single, `/api/v1/runs/${o.apiId}`)).json().run;
      expect(orun.repos[0].reviewResults[0].summary).toBe('slice');
    });

    it('runReviewers reads the snapshot or falls back to the built-ins', () => {
      expect(runReviewers(null)).toEqual(BUILTINS);
      expect(runReviewers('x')).toEqual(BUILTINS);
      expect(runReviewers({ reviewers: [] })).toEqual(BUILTINS);
      expect(runReviewers({ reviewers: [{ id: 1 }, null, { id: 'a' }] })).toEqual(BUILTINS);
      expect(
        runReviewers({
          reviewers: [
            { id: 'tester', name: 'T', blockAt: 'never' },
            { id: 'bad' },
            { id: 'sec', name: 'Sec', blockAt: 'major' },
          ],
        }),
      ).toEqual([
        { id: 'tester', nodeId: '@tester', name: 'T', block: 'advice' },
        { id: 'sec', nodeId: '@sec', name: 'Sec', block: 'block' },
      ]);
    });
  });
});

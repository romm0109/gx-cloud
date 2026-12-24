import {
  githubConnections,
  repos,
  runEvents,
  runRepos,
  runs,
  taskDeps,
  tasks,
} from '@graph-execution-cloud/db';
import { fromApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedSandbox } from '../../../test/runs.js';
import { isHoursRefunded } from '../../../test/usage.js';
import { buildApp } from '../../app.js';
import { INVALID_PLAN_DETAIL } from '../../runner-api/handlers/tasks-planned.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 18_000;
let seq = 0;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
});

/** A user with one repo and a run in `planning`, with a sandbox that said hello. */
async function planningRun() {
  const id = ++n;
  const gh = { id, login: `octo-${id}`, token: `gho_tasks_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const api = await deps.fakes.github.addRepo({
    owner: `acme-${id}`,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const { key } = await createApiKey(app, cookie);
  const g = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext: g.ciphertext,
    encryptionKeyVersion: g.keyVersion,
    scopes: ['repo', 'read:org'],
  });
  await deps.db.insert(repos).values({
    userId,
    githubRepoId: api.id,
    fullName: api.fullName,
    isPrivate: true,
  });
  const res = await mcpCall(app, key, 'start_run', {
    prd: '# P\n',
    repos: [{ fullName: api.fullName }],
    accessMode: 'subscription',
  });
  expect(res.error).toBeUndefined();
  const apiId = res.result.structuredContent.run.id as string;
  const runId = fromApiId('run', apiId);
  const { token } = await seedSandbox(deps, runId);
  await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  await deps.db
    .update(runs)
    .set({ status: 'planning' })
    .where(eq(runs.id, runId));
  const [runRepo] = await deps.db
    .select()
    .from(runRepos)
    .where(eq(runRepos.runId, runId));
  return { cookie, apiId, runId, token, runRepoId: runRepo!.id };
}

async function send(token: string, events: unknown[]) {
  const res = await app.inject({
    method: 'POST',
    url: '/runner/v1/events',
    headers: { authorization: `Bearer ${token}` },
    payload: { seq: ++seq, events },
  });
  expect(res.statusCode, res.body).toBe(200);
}

const task = (
  engineTaskId: string,
  runRepoId: string,
  dependsOn: string[] = [],
) => ({
  engineTaskId,
  runRepoId,
  title: `Task ${engineTaskId}`,
  spec: `Spec ${engineTaskId}`,
  dependsOn,
});
/** A task list as one slice holding every task (every run is sliced, run redesign R8). */
const planned = (tasksList: { runRepoId: string }[], replaces = false) => ({
  type: 'tasks_planned',
  tasks: tasksList.map((t) => ({ ...t, sliceSeq: 1 })),
  replaces,
  slices: [
    {
      seq: 1,
      title: 'All',
      summary: 'Everything.',
      parentSeq: null,
      repos: [...new Set(tasksList.map((t) => t.runRepoId))],
    },
  ],
});
const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const tasksOf = (runId: string) =>
  deps.db
    .select()
    .from(tasks)
    .where(eq(tasks.runId, runId))
    .orderBy(asc(tasks.seq));

describe('tasks_planned', () => {
  it('saves the tasks with seqs in order and their dependencies, and the run moves to running', async () => {
    const r = await planningRun();
    await send(r.token, [
      planned([
        task('a', r.runRepoId),
        task('b', r.runRepoId, ['a']),
        task('c', r.runRepoId, ['a', 'b']),
      ]),
      { type: 'phase', phase: 'running' },
    ]);
    const rows = await tasksOf(r.runId);
    expect(
      rows.map((t) => [
        t.seq,
        t.engineTaskId,
        t.title,
        t.spec,
        t.state,
        t.provider,
        t.runRepoId,
      ]),
    ).toEqual([
      [1, 'a', 'Task a', 'Spec a', 'not_started', 'claude', r.runRepoId],
      [2, 'b', 'Task b', 'Spec b', 'not_started', 'claude', r.runRepoId],
      [3, 'c', 'Task c', 'Spec c', 'not_started', 'claude', r.runRepoId],
    ]);
    const idOf = Object.fromEntries(rows.map((t) => [t.engineTaskId, t.id]));
    const depRows = await deps.db.select().from(taskDeps);
    const mine = depRows.filter((d) => rows.some((t) => t.id === d.taskId));
    expect(mine).toEqual(
      expect.arrayContaining([
        { taskId: idOf.b, dependsOnId: idOf.a },
        { taskId: idOf.c, dependsOnId: idOf.a },
        { taskId: idOf.c, dependsOnId: idOf.b },
      ]),
    );
    expect(mine).toHaveLength(3);
    expect((await runOf(r.runId)).status).toBe('running');
    const ev = await deps.db
      .select()
      .from(runEvents)
      .where(
        and(eq(runEvents.runId, r.runId), eq(runEvents.type, 'tasks.planned')),
      );
    expect(ev.map((e) => e.data)).toEqual([{ count: 3, replaces: false }]);

    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${r.apiId}`,
      headers: { cookie: r.cookie },
    });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.run.tasks).toEqual([
      expect.objectContaining({
        seq: 1,
        title: 'Task a',
        state: 'not_started',
        deps: [],
        blocked: false,
        waitingOnSeq: null,
      }),
      expect.objectContaining({
        seq: 2,
        title: 'Task b',
        deps: [1],
        blocked: false,
      }),
      expect.objectContaining({
        seq: 3,
        title: 'Task c',
        deps: [1, 2],
        blocked: false,
      }),
    ]);
    expect(body.run.tasks[0].id).toMatch(/^task_/);
    expect(body.run.tasksTotal).toBe(3);
  });

  it('ignores a repeated list without replaces', async () => {
    const r = await planningRun();
    await send(r.token, [planned([task('1', r.runRepoId)])]);
    await send(r.token, [
      planned([task('1', r.runRepoId), task('2', r.runRepoId)]),
    ]);
    expect((await tasksOf(r.runId)).map((t) => t.engineTaskId)).toEqual(['1']);
  });

  it('moves to running without task approval, and stays in planning with it', async () => {
    const off = await planningRun();
    await send(off.token, [planned([task('1', off.runRepoId)])]);
    expect((await runOf(off.runId)).status).toBe('running');
    const on = await planningRun();
    await deps.db
      .update(runs)
      .set({ taskApproval: true })
      .where(eq(runs.id, on.runId));
    await send(on.token, [planned([task('1', on.runRepoId)])]);
    expect((await runOf(on.runId)).status).toBe('planning');
  });

  it('replaces the list before any task started, and ignores a replacement after', async () => {
    const r = await planningRun();
    await deps.db
      .update(runs)
      .set({ taskApproval: true })
      .where(eq(runs.id, r.runId));
    await send(r.token, [
      planned([task('1', r.runRepoId), task('2', r.runRepoId, ['1'])]),
    ]);
    await send(r.token, [
      planned(
        [
          task('x', r.runRepoId),
          task('y', r.runRepoId),
          task('z', r.runRepoId, ['x']),
        ],
        true,
      ),
    ]);
    const rows = await tasksOf(r.runId);
    expect(rows.map((t) => [t.seq, t.engineTaskId])).toEqual([
      [1, 'x'],
      [2, 'y'],
      [3, 'z'],
    ]);
    expect((await runOf(r.runId)).status).toBe('planning');

    await deps.db
      .update(tasks)
      .set({ state: 'running', startedAt: new Date() })
      .where(eq(tasks.id, rows[0]!.id));
    await send(r.token, [planned([task('q', r.runRepoId)], true)]);
    expect((await tasksOf(r.runId)).map((t) => t.engineTaskId)).toEqual([
      'x',
      'y',
      'z',
    ]);
    expect(await runOf(r.runId)).toMatchObject({
      status: 'planning',
      endReason: null,
    });
  });

  it('saves a 30-task plan, even for a run whose stored limits still have the old tasksPerRun', async () => {
    const r = await planningRun();
    // Runs started before the task limit was removed kept `tasksPerRun` in `runs.limits`.
    const old = await runOf(r.runId);
    await deps.db
      .update(runs)
      .set({ limits: { ...(old.limits as object), tasksPerRun: 20 } })
      .where(eq(runs.id, r.runId));
    const thirty = Array.from({ length: 30 }, (_, i) =>
      task(String(i + 1), r.runRepoId, i === 0 ? [] : ['1']),
    );
    await send(r.token, [planned(thirty), { type: 'phase', phase: 'running' }]);
    expect(await tasksOf(r.runId)).toHaveLength(30);
    expect((await runOf(r.runId)).status).toBe('running');
  });

  const invalid: [string, (runRepoId: string) => { runRepoId: string }[]][] = [
    [
      'an unknown repo',
      () => [task('1', '0190a3b4-0000-7000-8000-00000000dead')],
    ],
    ['an unknown dependency', (rr) => [task('1', rr, ['9'])]],
    [
      'a cycle',
      (rr) => [
        task('1', rr, ['3']),
        task('2', rr, ['1']),
        task('3', rr, ['2']),
      ],
    ],
    ['a self-dependency', (rr) => [task('1', rr, ['1'])]],
    ['a duplicate task id', (rr) => [task('1', rr), task('1', rr)]],
  ];
  it.each(invalid)(
    'fails the run with a refund for %s',
    async (_name, make) => {
      const r = await planningRun();
      await send(r.token, [
        planned(make(r.runRepoId)),
        { type: 'phase', phase: 'running' },
      ]);
      expect(await tasksOf(r.runId)).toEqual([]);
      expect(await runOf(r.runId)).toMatchObject({
        status: 'failed',
        endReason: 'internal_error',
        endDetail: INVALID_PLAN_DETAIL,
      });
      expect(await isHoursRefunded(deps, r.runId)).toBe(true);
    },
  );
});

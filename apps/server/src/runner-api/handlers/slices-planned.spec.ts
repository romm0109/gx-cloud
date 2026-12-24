import {
  repos,
  runRepos,
  runs,
  sliceRepos,
  slices,
  tasks,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { asc, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { INVALID_PLAN_DETAIL } from './tasks-planned.js';

/** `tasks_planned` on a sliced run saves its slices (stacked-slices PRD §7.4). */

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

/** A seeded run in planning with two repos: api (base `main`) and web (base `develop`). */
async function twoRepoRun() {
  const seeded = await seedRun(deps);
  const [webRepo] = await deps.db
    .insert(repos)
    .values({
      userId: seeded.user.id,
      githubRepoId: 700_000 + ++seq,
      fullName: seeded.repo.fullName.replace('/api', '/web'),
      isPrivate: true,
    })
    .returning();
  const [web] = await deps.db
    .insert(runRepos)
    .values({
      runId: seeded.run.id,
      repoId: webRepo!.id,
      githubRepoId: webRepo!.githubRepoId,
      fullName: webRepo!.fullName,
      position: 1,
      baseBranch: 'develop',
      baseSha: 'b'.repeat(40),
      headBranch: seeded.runRepo.headBranch,
    })
    .returning();
  await deps.db
    .update(runs)
    .set({ status: 'planning' })
    .where(eq(runs.id, seeded.run.id));
  const { token } = await seedSandbox(deps, seeded.run.id);
  return { ...seeded, api: seeded.runRepo, web: web!, token };
}

const task = (id: string, runRepoId: string, sliceSeq?: number, dependsOn: string[] = []) => ({
  engineTaskId: id,
  runRepoId,
  title: `Task ${id}`,
  spec: `Spec ${id}`,
  dependsOn,
  ...(sliceSeq === undefined ? {} : { sliceSeq }),
});
const slice = (seq: number, parentSeq: number | null, repoIds: string[]) => ({
  seq,
  title: `Slice ${seq}`,
  summary: `Slice ${seq} works.`,
  prdExcerpt: `Part ${seq} of the PRD`,
  parentSeq,
  repos: repoIds,
});

const runOf = async (id: string) => (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const slicesOf = (runId: string) =>
  deps.db.select().from(slices).where(eq(slices.runId, runId)).orderBy(asc(slices.seq));
const sliceReposOf = async (sliceIds: string[]) =>
  sliceIds.length === 0
    ? []
    : deps.db.select().from(sliceRepos).where(inArray(sliceRepos.sliceId, sliceIds));

describe('tasks_planned on a sliced run', () => {
  it('saves the slices, their repos with branches and bases, and each task’s slice', async () => {
    const r = await twoRepoRun();
    const branch = (n: number) => `gx/${toApiId('run', r.run.id)}-s${n}`;
    // 1: api + web, root. 2: api only, root. 3: web only, child of 1.
    // 4: api only, child of 3 (3 has no api branch: stacks on 1's). 5: web only, child of 2 (api only).
    await send(r.token, [
      {
        type: 'tasks_planned',
        replaces: false,
        tasks: [
          task('1', r.api.id, 1),
          task('2', r.web.id, 1),
          task('3', r.api.id, 2),
          task('4', r.web.id, 3, ['2']),
          task('5', r.api.id, 4, ['1']),
          task('6', r.web.id, 5),
        ],
        slices: [
          slice(1, null, [r.api.id, r.web.id]),
          slice(2, null, [r.api.id]),
          slice(3, 1, [r.web.id]),
          slice(4, 3, [r.api.id]),
          slice(5, 2, [r.web.id]),
        ],
      },
    ]);
    const run = await runOf(r.run.id);
    expect(run.status).toBe('running');

    const sliceRows = await slicesOf(r.run.id);
    const idOf = new Map(sliceRows.map((s) => [s.seq, s.id]));
    expect(sliceRows.map((s) => s.prdExcerpt)).toEqual([1, 2, 3, 4, 5].map((n) => `Part ${n} of the PRD`));
    expect(sliceRows.map((s) => [s.seq, s.title, s.summary, s.state, s.parentSliceId])).toEqual([
      [1, 'Slice 1', 'Slice 1 works.', 'pending', null],
      [2, 'Slice 2', 'Slice 2 works.', 'pending', null],
      [3, 'Slice 3', 'Slice 3 works.', 'pending', idOf.get(1)],
      [4, 'Slice 4', 'Slice 4 works.', 'pending', idOf.get(3)],
      [5, 'Slice 5', 'Slice 5 works.', 'pending', idOf.get(2)],
    ]);

    const seqOf = new Map(sliceRows.map((s) => [s.id, s.seq]));
    const repoName = new Map([
      [r.api.id, 'api'],
      [r.web.id, 'web'],
    ]);
    const repoRows = (await sliceReposOf([...idOf.values()]))
      .map((x) => [seqOf.get(x.sliceId), repoName.get(x.runRepoId), x.headBranch, x.baseRef])
      .sort((a, b) => `${a[0]}${a[1]}`.localeCompare(`${b[0]}${b[1]}`));
    expect(repoRows).toEqual([
      [1, 'api', branch(1), 'main'],
      [1, 'web', branch(1), 'develop'],
      [2, 'api', branch(2), 'main'],
      [3, 'web', branch(3), branch(1)],
      // Its parent (3) doesn't touch api; its grandparent (1) does.
      [4, 'api', branch(4), branch(1)],
      // A web-only child of an api-only parent starts from web's base branch.
      [5, 'web', branch(5), 'develop'],
    ]);

    const taskRows = await deps.db.select().from(tasks).where(eq(tasks.runId, r.run.id)).orderBy(asc(tasks.seq));
    expect(taskRows.map((t) => [t.engineTaskId, seqOf.get(t.sliceId!)])).toEqual([
      ['1', 1],
      ['2', 1],
      ['3', 2],
      ['4', 3],
      ['5', 4],
      ['6', 5],
    ]);
  });

  it('replaces the slices with the tasks after feedback', async () => {
    const r = await twoRepoRun();
    await send(r.token, [
      { type: 'tasks_planned', replaces: false, tasks: [task('1', r.api.id, 1)], slices: [slice(1, null, [r.api.id])] },
    ]);
    await deps.db.update(runs).set({ status: 'planning' }).where(eq(runs.id, r.run.id));
    await send(r.token, [
      {
        type: 'tasks_planned',
        replaces: true,
        tasks: [task('1', r.web.id, 1), task('2', r.web.id, 2)],
        slices: [slice(1, null, [r.web.id]), slice(2, null, [r.web.id])],
      },
    ]);
    const sliceRows = await slicesOf(r.run.id);
    expect(sliceRows.map((s) => s.seq)).toEqual([1, 2]);
    const repoRows = await sliceReposOf(sliceRows.map((s) => s.id));
    expect(repoRows.map((x) => x.runRepoId)).toEqual([r.web.id, r.web.id]);
  });

  it.each([
    ['an empty slice list', [], [task('1', 'API', 1)]],
    ['an unknown parent', [slice(1, 7, ['API'])], [task('1', 'API', 1)]],
    ['a parent cycle', [slice(1, 2, ['API']), slice(2, 1, ['API'])], [task('1', 'API', 1), task('2', 'API', 2)]],
    ['a task with an unknown slice', [slice(1, null, ['API'])], [task('1', 'API', 1), task('2', 'API', 3)]],
    ['a task without a slice', [slice(1, null, ['API'])], [task('1', 'API', 1), task('2', 'API')]],
  ])('fails the run on %s, saving nothing', async (_name, sliceList, taskList) => {
    const r = await twoRepoRun();
    const fix = <T extends { runRepoId?: string; repos?: string[] }>(x: T): T => ({
      ...x,
      ...(x.runRepoId ? { runRepoId: r.api.id } : {}),
      ...(x.repos ? { repos: x.repos.map(() => r.api.id) } : {}),
    });
    await send(r.token, [
      {
        type: 'tasks_planned',
        replaces: false,
        tasks: taskList.map(fix),
        ...(sliceList ? { slices: sliceList.map(fix) } : {}),
      },
    ]);
    const run = await runOf(r.run.id);
    expect(run.status).toBe('failed');
    expect(run.endDetail).toBe(INVALID_PLAN_DETAIL);
    expect(await slicesOf(r.run.id)).toEqual([]);
    expect(await deps.db.select().from(tasks).where(eq(tasks.runId, r.run.id))).toEqual([]);
  });
});

describe('tasks_planned without slices (an older runner)', () => {
  it('saves one slice holding every task: every run is sliced (run redesign R8)', async () => {
    const r = await twoRepoRun();
    await send(r.token, [
      {
        type: 'tasks_planned',
        replaces: false,
        tasks: [
          { engineTaskId: '1', runRepoId: r.api.id, title: 'T1', spec: 'S1', dependsOn: [] },
          { engineTaskId: '2', runRepoId: r.web.id, title: 'T2', spec: 'S2', dependsOn: [] },
        ],
      },
    ]);
    expect((await runOf(r.run.id)).status).toBe('running');
    const rows = await slicesOf(r.run.id);
    expect(rows).toHaveLength(1);
    const taskRows = await deps.db.select().from(tasks).where(eq(tasks.runId, r.run.id));
    expect(taskRows).toHaveLength(2);
    expect(taskRows.every((t) => t.sliceId === rows[0]!.id)).toBe(true);
  });
});

import { runRepos, sliceRepos, slices } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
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

const result = (name: string) => ({
  id: name.toLowerCase(),
  name,
  block: 'advice' as const,
  status: 'reviewed' as const,
  summary: null,
  findings: [],
});

async function startedRun() {
  const seeded = await seedRun(deps);
  const { token } = await seedSandbox(deps, seeded.run.id);
  await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  return { ...seeded, token };
}

describe('review_results', () => {
  it('is stored on the run repo without sliceSeq, and replaced by the next event', async () => {
    const r = await startedRun();
    const stored = async () =>
      (
        await deps.db
          .select()
          .from(runRepos)
          .where(eq(runRepos.id, r.runRepo.id))
      )[0]!.reviewResults;
    expect(await stored()).toBeNull();
    await send(r.token, [
      {
        type: 'review_results',
        runRepoId: r.runRepo.id,
        reviewers: [result('A')],
      },
    ]);
    expect(await stored()).toEqual([result('A')]);
    await send(r.token, [
      {
        type: 'review_results',
        runRepoId: r.runRepo.id,
        reviewers: [result('B')],
      },
    ]);
    expect(await stored()).toEqual([result('B')]);
  });

  it('is stored on the slice repo with sliceSeq, and skipped when the slice repo is missing', async () => {
    const r = await startedRun();
    const [slice] = await deps.db
      .insert(slices)
      .values({
        runId: r.run.id,
        seq: 1,
        title: 'A',
        summary: 'a',
        state: 'running',
      })
      .returning();
    await deps.db.insert(sliceRepos).values({
      sliceId: slice!.id,
      runRepoId: r.runRepo.id,
      headBranch: 'gx/run',
      baseRef: 'main',
    });
    const stored = async () =>
      (
        await deps.db
          .select()
          .from(sliceRepos)
          .where(eq(sliceRepos.sliceId, slice!.id))
      )[0]!.reviewResults;
    await send(r.token, [
      {
        type: 'review_results',
        runRepoId: r.runRepo.id,
        sliceSeq: 1,
        reviewers: [result('A')],
      },
    ]);
    expect(await stored()).toEqual([result('A')]);
    await send(r.token, [
      {
        type: 'review_results',
        runRepoId: r.runRepo.id,
        sliceSeq: 1,
        reviewers: [result('B')],
      },
      {
        type: 'review_results',
        runRepoId: r.runRepo.id,
        sliceSeq: 9,
        reviewers: [result('C')],
      },
    ]);
    expect(await stored()).toEqual([result('B')]);
    const [rr] = await deps.db
      .select()
      .from(runRepos)
      .where(eq(runRepos.id, r.runRepo.id));
    expect(rr!.reviewResults).toBeNull();
  });
});

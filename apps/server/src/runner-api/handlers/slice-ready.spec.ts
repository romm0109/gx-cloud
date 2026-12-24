import { sliceRepos, slices } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { publishQueue } from '../../modules/prs/slice-publish.js';
import { bundleHead } from './slice-ready.js';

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

async function slicedRun() {
  const seeded = await seedRun(deps);
  const { token } = await seedSandbox(deps, seeded.run.id);
  await app.inject({
    method: 'POST',
    url: '/runner/v1/hello',
    headers: { authorization: `Bearer ${token}` },
    payload: { generation: 1 },
  });
  const [s1] = await deps.db
    .insert(slices)
    .values({ runId: seeded.run.id, seq: 1, title: 'A', summary: 'a' })
    .returning();
  await deps.db.insert(sliceRepos).values({
    sliceId: s1!.id,
    runRepoId: seeded.runRepo.id,
    headBranch: 'gx/run-s1',
    baseRef: 'main',
  });
  return { ...seeded, token, s1: s1! };
}

const jobsOf = async (runId: string) =>
  (
    await deps.pool.query<{ task_identifier: string; key: string }>(
      `select task_identifier, key from graphile_worker.jobs where queue_name = $1`,
      [publishQueue(runId)],
    )
  ).rows;

describe('slice_ready (run-retry PRD §7.8)', () => {
  it('stores the bundle on the slice repo and makes it pending; once the slice passes, its demo sandbox comes first (R13)', async () => {
    const r = await slicedRun();
    const ready = {
      type: 'slice_ready',
      sliceSeq: 1,
      repos: [
        {
          sliceSeq: 1,
          runRepoId: r.runRepo.id,
          bundleKey: 'runs/x/bundles/a-s1.bundle',
          finalBaseSha: 'b'.repeat(40),
          setupFileAdded: true,
        },
      ],
    };
    await send(r.token, [ready]);
    const [row] = await deps.db.select().from(sliceRepos).where(eq(sliceRepos.sliceId, r.s1.id));
    expect(row).toMatchObject({
      bundleKey: 'runs/x/bundles/a-s1.bundle',
      finalBaseSha: 'b'.repeat(40),
      setupFileAdded: true,
      publishState: 'pending',
    });
    // Not passed yet: nothing queued. Passed: its demo sandbox, and still no `publish_slice`.
    expect(await jobsOf(r.run.id)).toEqual([]);
    await send(r.token, [{ type: 'slice_state', sliceSeq: 1, state: 'passed' }]);
    expect(await jobsOf(r.run.id)).toEqual([]);
    const { rows } = await deps.pool.query<{ key: string }>(
      `select key from graphile_worker.jobs where task_identifier = 'create_sandbox' and key like $1`,
      [`%:demo:%`],
    );
    expect(rows.map((x) => x.key)).toContain(`create_sandbox:${r.run.id}:demo:${r.s1.id}:1`);

    // The same event again changes nothing, even once the slice is published.
    await deps.db
      .update(sliceRepos)
      .set({ publishState: 'published' })
      .where(eq(sliceRepos.sliceId, r.s1.id));
    await send(r.token, [ready]);
    const [again] = await deps.db.select().from(sliceRepos).where(eq(sliceRepos.sliceId, r.s1.id));
    expect(again!.publishState).toBe('published');
  });

  it('a slice that changed nothing in a repo has nothing to publish there', async () => {
    const r = await slicedRun();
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
          },
        ],
      },
    ]);
    const [row] = await deps.db.select().from(sliceRepos).where(eq(sliceRepos.sliceId, r.s1.id));
    expect(row!.publishState).toBeNull();
    expect(await jobsOf(r.run.id)).toEqual([]);
  });
  it('skips a published slice repo sent again with the same branch head (a retry after the end)', async () => {
    const r = await slicedRun();
    const head = 'c'.repeat(40);
    const bundle = (sha: string) =>
      Buffer.from(`# v2 git bundle\n-${'b'.repeat(40)} base\n${sha} refs/heads/gx/run-s1\n\nPACK`);
    await deps.store.put('runs/x/bundles/old.bundle', bundle(head));
    await deps.store.put('runs/x/bundles/same.bundle', bundle(head));
    await deps.store.put('runs/x/bundles/new.bundle', bundle('d'.repeat(40)));
    expect(bundleHead(bundle(head))).toBe(head);
    // A passed slice whose demo is in: content sent again goes straight to `publish_slice`.
    await deps.db
      .update(slices)
      .set({
        state: 'passed',
        demo: {
          status: 'skipped',
          reason: 'nothing_to_show',
          detail: null,
          manifestKey: null,
          plan: null,
          videos: [],
          gifKey: null,
          api: [],
          cli: [],
          mocked: [],
          problems: [],
        },
      })
      .where(eq(slices.id, r.s1.id));
    await deps.db
      .update(sliceRepos)
      .set({
        bundleKey: 'runs/x/bundles/old.bundle',
        finalBaseSha: 'b'.repeat(40),
        publishState: 'published',
        pushedSha: 'e'.repeat(40),
        prNumber: 4,
      })
      .where(eq(sliceRepos.sliceId, r.s1.id));
    const ready = (bundleKey: string) => ({
      type: 'slice_ready',
      sliceSeq: 1,
      repos: [
        {
          sliceSeq: 1,
          runRepoId: r.runRepo.id,
          bundleKey,
          finalBaseSha: 'b'.repeat(40),
          setupFileAdded: false,
        },
      ],
    });
    await send(r.token, [ready('runs/x/bundles/same.bundle')]);
    const [same] = await deps.db.select().from(sliceRepos).where(eq(sliceRepos.sliceId, r.s1.id));
    expect(same).toMatchObject({ bundleKey: 'runs/x/bundles/old.bundle', publishState: 'published' });
    expect(await jobsOf(r.run.id)).toEqual([]);

    // New content: stored and published again.
    await send(r.token, [ready('runs/x/bundles/new.bundle')]);
    const [changed] = await deps.db.select().from(sliceRepos).where(eq(sliceRepos.sliceId, r.s1.id));
    expect(changed).toMatchObject({ bundleKey: 'runs/x/bundles/new.bundle', publishState: 'pending' });
    expect(await jobsOf(r.run.id)).toHaveLength(1);
  });
});

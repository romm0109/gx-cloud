import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DemoView } from '@graph-execution-cloud/contracts';
import {
  githubConnections,
  notifications,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  withTx,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  runJobsUntilIdle,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../test/helpers.js';
import { seedRun, seedSandbox } from '../../test/runs.js';
import { seedSlicedRun, type SliceDef } from '../../test/sliced-run.js';
import { buildApp } from '../app.js';
import { DEMO_TIMEOUT_MS } from '../modules/sandboxes/demo-jobs.js';
import { resumePublishingForRun } from '../modules/prs/github-hold.js';
import { hashToken, newRunToken } from '../modules/sandboxes/service.js';

/**
 * Demo sandboxes (run redesign R13): a passed slice gets one demo sandbox and no PR yet; its
 * `demo_finished` opens the PR with the demo (`publish_slice`), a failure is retried once in a new
 * demo sandbox, and a second failure opens the PR with "No demo: <reason>" and one `demo_skipped`.
 */

let deps: TestDeps;
let app: FastifyInstance;
let tmp: string;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
  tmp = mkdtempSync(join(tmpdir(), 'gx-demo-spec-'));
});
afterAll(async () => {
  await app?.close();
  await deps?.close();
  rmSync(tmp, { recursive: true, force: true });
});
beforeEach(() => deps.clock.set(TEST_START_TIME));

const call = (token: string, url: string, payload: unknown) =>
  app.inject({
    method: 'POST',
    url: `/runner/v1${url}`,
    headers: { authorization: `Bearer ${token}` },
    payload: payload as object,
  });

let seq = 0;
/** Sends events as one sandbox (each batch with the next `seq`). */
const send = (token: string, events: unknown[]) =>
  call(token, '/events', { seq: ++seq, events });

const runOf = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;

/** The run's queued jobs of `task` (their keys). */
const jobsOf = async (task: string, runId: string) =>
  (
    await deps.pool.query<{ key: string }>(
      `select key from graphile_worker.jobs where task_identifier = $1 and key like $2 order by id`,
      [task, `%${runId}%`],
    )
  ).rows.map((r) => r.key);

const demoSandboxes = (runId: string) =>
  deps.db
    .select()
    .from(sandboxes)
    .where(and(eq(sandboxes.runId, runId), eq(sandboxes.job, 'demo')))
    .orderBy(asc(sandboxes.generation));

const skippedNotes = (userId: string) =>
  deps.db
    .select()
    .from(notifications)
    .where(and(eq(notifications.userId, userId), eq(notifications.kind, 'demo_skipped')));

/** Two root slices, both building: `Cart` (1) and `Receipts` (2), each with its branch. */
const TWO_BUILDING: SliceDef[] = [
  {
    seq: 1,
    title: 'Cart',
    state: 'running',
    parent: null,
    tasks: [{ title: 'Add the cart', state: 'merged' }],
    files: { 'src/cart.ts': 'export const cart = 1;\n' },
  },
  {
    seq: 2,
    title: 'Receipts',
    state: 'running',
    parent: null,
    tasks: [{ title: 'Add receipts', state: 'running' }],
    files: { 'src/receipts.ts': 'export const receipts = 1;\n' },
  },
];

/**
 * A running run whose slice 1 just passed in its slice sandbox (`slice_ready`, `slice_state`,
 * `slice_finished`) while slice 2 still builds.
 */
async function slicePassed() {
  const s = await seedSlicedRun(deps, tmp, { slices: TWO_BUILDING, status: 'running' });
  const bundleKey = await s.sliceBundle(1);
  const sliceId = s.ids.get(1)!;
  const slice = await seedSandbox(deps, s.run.id, { job: 'slice', sliceId, status: 'running' });
  const repo = { runRepoId: s.rr.id, bundleKey, finalBaseSha: s.base, setupFileAdded: false };
  const res = await send(slice.token, [
    { type: 'slice_ready', sliceSeq: 1, repos: [repo] },
    { type: 'slice_state', sliceSeq: 1, state: 'passed' },
    { type: 'slice_finished', sliceSeq: 1, state: 'passed', repos: [{ ...repo, sliceSeq: 1 }] },
  ]);
  expect(res.statusCode).toBe(200);
  return { ...s, sliceId };
}

/** The demo sandbox of `attempt` for slice 1, live, with a run token. */
const demoSandbox = (s: Awaited<ReturnType<typeof slicePassed>>, attempt = 1) =>
  seedSandbox(deps, s.run.id, {
    job: 'demo',
    sliceId: s.sliceId,
    generation: attempt,
    status: 'running',
  });

/** A run token for a sandbox `create_sandbox` made, which is now running. */
async function rowToken(row: { id: string }) {
  const token = newRunToken();
  await deps.db
    .update(sandboxes)
    .set({ runTokenHash: hashToken(token), status: 'running' })
    .where(eq(sandboxes.id, row.id));
  return { token };
}

const sliceView = (runId: string, sliceSeq: number): DemoView => {
  const p = `runs/${runId}/demo/s${sliceSeq}/`;
  return {
    status: 'recorded',
    reason: null,
    detail: null,
    manifestKey: `${p}manifest.json`,
    plan: `Shows slice ${sliceSeq}: adding an item to the cart.`,
    videos: [{ title: 'Flow', videoKey: `${p}video-0.mp4`, gifKey: `${p}demo.gif` }],
    gifKey: `${p}demo.gif`,
    api: [],
    cli: [{ title: 'List the cart', command: 'gx cart ls', output: '1 item' }],
    mocked: [],
    problems: [],
  };
};
const recorded = (manifestKey: string | null) => ({
  status: 'recorded',
  reason: null,
  detail: null,
  manifestKey,
});
const failed = (reason = 'agent_failed', detail = 'fake demo failure') => ({
  status: 'skipped',
  reason,
  detail,
  manifestKey: null,
});
const demoFinished = (demo: unknown, sliceSeq = 1) => ({
  type: 'demo_finished',
  sliceSeq,
  demo,
  repos: [],
});

describe('POST /runner/v1/uploads (demo kinds)', () => {
  it('returns the demo key of each kind, a slice’s under its own folder', async () => {
    const { run, runRepo } = await seedRun(deps, { status: 'running' });
    const { token } = await seedSandbox(deps, run.id, { status: 'running' });
    const cases = [
      [
        { kind: 'demo_file', runRepoId: runRepo.id },
        `runs/${run.id}/demo/demo-file-${runRepo.id}.md`,
      ],
      [{ kind: 'demo_video', index: 0 }, `runs/${run.id}/demo/video-0.mp4`],
      [{ kind: 'demo_video', index: 1, sliceSeq: 2 }, `runs/${run.id}/demo/s2/video-1.mp4`],
      [{ kind: 'demo_gif', sliceSeq: 2 }, `runs/${run.id}/demo/s2/demo.gif`],
      [{ kind: 'demo_manifest', sliceSeq: 2 }, `runs/${run.id}/demo/s2/manifest.json`],
    ] as const;
    for (const [body, key] of cases) {
      const res = await call(token, '/uploads', body);
      expect(res.statusCode).toBe(200);
      expect(res.json().key).toBe(key);
    }
    expect((await call(token, '/uploads', { kind: 'demo_video' })).statusCode).toBe(400);
  });
});

describe('a passed slice gets a demo sandbox before its PR', () => {
  it('creates exactly one demo sandbox (40-minute deadline) and no publish_slice; the run keeps running', async () => {
    const s = await slicePassed();
    expect(await jobsOf('create_sandbox', s.run.id)).toContain(
      `create_sandbox:${s.run.id}:demo:${s.sliceId}:1`,
    );
    expect(await jobsOf('publish_slice', s.run.id)).toEqual([]);
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
    const boxes = await demoSandboxes(s.run.id);
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toMatchObject({ generation: 1, sliceId: s.sliceId });
    expect(boxes[0]!.stepDeadlineAt).toEqual(
      new Date(TEST_START_TIME.getTime() + DEMO_TIMEOUT_MS),
    );
    // Slice 2 still builds: the run stays running, and no PR opened.
    expect((await runOf(s.run.id)).status).toBe('running');
    expect(deps.fakes.github.pullRequests(s.api)).toEqual([]);
  });

  it('hands the demo sandbox its slice, its bundle, its tasks and its budget in the hello config', async () => {
    const s = await slicePassed();
    const box = await demoSandbox(s);
    const res = await call(box.token, '/hello', { generation: 1 });
    expect(res.statusCode).toBe(200);
    const config = res.json();
    expect(config.job).toBe('demo');
    expect(config.restore).toBeNull();
    expect(config.demo).toMatchObject({
      seq: 1,
      title: 'Cart',
      budgetMs: DEMO_TIMEOUT_MS,
      repos: [{ runRepoId: s.rr.id, url: expect.any(String) }],
      tasks: [{ title: 'Add the cart' }],
    });
    expect(config.demo.repos[0].parent).toBeUndefined();
    expect(config.repos.map((r: { runRepoId: string }) => r.runRepoId)).toEqual([s.rr.id]);
  });
});

describe('demo_finished', () => {
  it('recorded: stores the demo, destroys the demo sandbox, and the PR opens Ready with the demo', async () => {
    const s = await slicePassed();
    const box = await demoSandbox(s);
    const view = sliceView(s.run.id, 1);
    await deps.store.put(view.manifestKey!, Buffer.from(JSON.stringify(view)));
    expect((await send(box.token, [demoFinished(recorded(view.manifestKey))])).statusCode).toBe(200);

    const [slice] = await deps.db.select().from(slices).where(eq(slices.id, s.sliceId));
    expect(slice!.demo).toEqual({ ...view, demoFileSkipped: null });
    expect(slice!.demoGifToken).toMatch(/^[A-Za-z0-9_-]{22,}$/);
    expect(slice!.state).toBe('passed');
    expect((await demoSandboxes(s.run.id))[0]!.destroyedAt).not.toBeNull();
    expect(await jobsOf('publish_slice', s.run.id)).toEqual([`publish_slice:${s.run.id}:1`]);

    await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    const [pr] = deps.fakes.github.pullRequests(s.api);
    expect(pr).toMatchObject({ head: s.branch(1), draft: false });
    expect(pr!.body).toContain('## Demo');
    expect(pr!.body).toContain('Shows slice 1: adding an item to the cart.');
    expect(pr!.body).not.toContain('No demo');
    // One `pr_ready`, no `demo_skipped`; the run goes on.
    const notes = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, s.user.id));
    expect(notes.map((n) => n.kind)).toEqual(['pr_ready']);
    expect((await runOf(s.run.id)).status).toBe('running');
  });

  it('one failure: a second demo sandbox, no PR yet', async () => {
    const s = await slicePassed();
    const box = await demoSandbox(s);
    await send(box.token, [demoFinished(failed())]);
    expect(await jobsOf('create_sandbox', s.run.id)).toContain(
      `create_sandbox:${s.run.id}:demo:${s.sliceId}:2`,
    );
    expect(await jobsOf('publish_slice', s.run.id)).toEqual([]);
    const [slice] = await deps.db.select().from(slices).where(eq(slices.id, s.sliceId));
    expect(slice!.demo).toBeNull();
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
    expect((await demoSandboxes(s.run.id)).map((b) => b.generation)).toEqual([1, 2]);
    expect(await skippedNotes(s.user.id)).toEqual([]);
  });

  it('two failures: the PR opens with "No demo: fake demo failure" and one demo_skipped', async () => {
    const s = await slicePassed();
    await send((await demoSandbox(s, 1)).token, [demoFinished(failed())]);
    const second = await demoSandbox(s, 2);
    await send(second.token, [demoFinished(failed())]);
    // Sent again: changes nothing.
    await send(second.token, [demoFinished(failed())]);

    const [slice] = await deps.db.select().from(slices).where(eq(slices.id, s.sliceId));
    expect(slice!.demo).toMatchObject({
      status: 'skipped',
      reason: 'agent_failed',
      detail: 'fake demo failure',
    });
    expect(await jobsOf('publish_slice', s.run.id)).toEqual([`publish_slice:${s.run.id}:1`]);
    const notes = await skippedNotes(s.user.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      text: 'No demo for Cart: fake demo failure',
      dedupeKey: `demo_skipped:${s.run.id}:1`,
      href: `/runs/${toApiId('run', s.run.id)}#demo`,
    });

    await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    const [pr] = deps.fakes.github.pullRequests(s.api);
    expect(pr!.draft).toBe(false);
    expect(pr!.body).toContain('No demo: fake demo failure.');
    expect((await runOf(s.run.id)).status).toBe('running');
  });

  it('GitHub access revoked: a failed demo waits for GitHub instead of counting, and reconnecting records it again', async () => {
    const s = await slicePassed();
    await deps.db
      .update(githubConnections)
      .set({ status: 'revoked' })
      .where(eq(githubConnections.userId, s.user.id));
    await send((await demoSandbox(s)).token, [
      { type: 'error', kind: 'ours', step: 'clone', cause: "Couldn't clone acme/api." },
    ]);
    // No retry, no "No demo": the slice's publish waits for GitHub.
    expect(await jobsOf('create_sandbox', s.run.id)).not.toContain(
      `create_sandbox:${s.run.id}:demo:${s.sliceId}:2`,
    );
    const [slice] = await deps.db.select().from(slices).where(eq(slices.id, s.sliceId));
    expect(slice!.demo).toBeNull();
    expect(await skippedNotes(s.user.id)).toEqual([]);
    const held = await deps.db.select().from(sliceRepos).where(eq(sliceRepos.sliceId, s.sliceId));
    expect(held.map((r) => r.publishState)).toEqual(['waiting_for_github']);
    await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    expect(deps.fakes.github.pullRequests(s.api)).toEqual([]);

    // Reconnected: a new demo sandbox, attempt 1 again (its failure is retried once).
    await deps.db
      .update(githubConnections)
      .set({ status: 'active' })
      .where(eq(githubConnections.userId, s.user.id));
    await withTx(deps.db, (tx) => resumePublishingForRun(tx, deps, s.run.id));
    await runJobsUntilIdle(deps, { only: ['create_sandbox'] });
    const boxes = await demoSandboxes(s.run.id);
    expect(boxes.map((b) => [b.generation, b.restarts])).toEqual([
      [1, 0],
      [2, 0],
    ]);
    await send((await rowToken(boxes[1]!)).token, [demoFinished(failed())]);
    expect(await jobsOf('create_sandbox', s.run.id)).toContain(
      `create_sandbox:${s.run.id}:demo:${s.sliceId}:3`,
    );
    expect(await skippedNotes(s.user.id)).toEqual([]);
  });

  it('nothing to show: no retry, the PR says so at once', async () => {
    const s = await slicePassed();
    await send((await demoSandbox(s)).token, [
      demoFinished(failed('nothing_to_show', 'The change has no UI, API or command to show.')),
    ]);
    expect(await jobsOf('create_sandbox', s.run.id)).not.toContain(
      `create_sandbox:${s.run.id}:demo:${s.sliceId}:2`,
    );
    expect(await jobsOf('publish_slice', s.run.id)).toEqual([`publish_slice:${s.run.id}:1`]);
    expect((await skippedNotes(s.user.id)).map((n) => n.text)).toEqual([
      'No demo for Cart: The change has no UI, API or command to show',
    ]);
  });

  it('an error event from the demo sandbox is a failed attempt, and doesn’t end the run', async () => {
    const s = await slicePassed();
    const box = await demoSandbox(s);
    await send(box.token, [
      { type: 'error', kind: 'user', step: 'demo_setup', cause: '`npm ci` failed in acme/api.' },
    ]);
    expect((await runOf(s.run.id)).status).toBe('running');
    expect(await jobsOf('create_sandbox', s.run.id)).toContain(
      `create_sandbox:${s.run.id}:demo:${s.sliceId}:2`,
    );
  });

  it('is ignored from a sandbox that isn’t the slice’s demo sandbox, or for another slice', async () => {
    const s = await slicePassed();
    const main = await seedSandbox(deps, s.run.id, { generation: 2, status: 'running' });
    await send(main.token, [demoFinished(recorded(null))]);
    const box = await demoSandbox(s);
    await send(box.token, [demoFinished(recorded(null), 2)]);
    const rows = await deps.db.select().from(slices).where(eq(slices.runId, s.run.id));
    expect(rows.map((r) => r.demo)).toEqual([null, null]);
    expect(await jobsOf('publish_slice', s.run.id)).toEqual([]);
  });

  it('demoFails: 2 on a one-slice run ends it done, with "No demo" and one demo_skipped', async () => {
    const s = await seedSlicedRun(deps, tmp, {
      slices: [{ ...TWO_BUILDING[0]!, title: 'Shop' }],
      status: 'running',
    });
    const bundleKey = await s.sliceBundle(1);
    const sliceId = s.ids.get(1)!;
    const slice = await seedSandbox(deps, s.run.id, { job: 'slice', sliceId, status: 'running' });
    const repo = { runRepoId: s.rr.id, bundleKey, finalBaseSha: s.base, setupFileAdded: false };
    await send(slice.token, [
      { type: 'slice_ready', sliceSeq: 1, repos: [repo] },
      { type: 'slice_state', sliceSeq: 1, state: 'passed' },
      { type: 'slice_finished', sliceSeq: 1, state: 'passed', repos: [{ ...repo, sliceSeq: 1 }] },
    ]);
    // No slice left to build: the PRs wait for the demo.
    expect((await runOf(s.run.id)).status).toBe('opening_prs');
    for (const attempt of [1, 2]) {
      const box = await seedSandbox(deps, s.run.id, {
        job: 'demo',
        sliceId,
        generation: attempt,
        status: 'running',
      });
      await send(box.token, [demoFinished(failed())]);
    }
    await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    const run = await runOf(s.run.id);
    expect(run.status).toBe('done');
    const [pr] = deps.fakes.github.pullRequests(s.api);
    expect(pr!.body).toContain('No demo: fake demo failure.');
    expect(await skippedNotes(s.user.id)).toHaveLength(1);
    const kinds = (
      await deps.db.select().from(notifications).where(eq(notifications.userId, s.user.id))
    ).map((n) => n.kind);
    expect(kinds.filter((k) => k === 'pr_ready')).toHaveLength(1);
  });
});

describe('GET /api/v1/runs/:id', () => {
  it('a one-slice run’s demo is its slice’s', async () => {
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const s = await seedSlicedRun(deps, tmp, {
      slices: [{ ...TWO_BUILDING[0]!, state: 'passed' }],
      status: 'running',
    });
    await deps.db.update(runs).set({ userId }).where(eq(runs.id, s.run.id));
    const get = async () =>
      (
        await app.inject({
          method: 'GET',
          url: `/api/v1/runs/${toApiId('run', s.run.id)}`,
          headers: { cookie },
        })
      ).json();
    expect((await get()).run.demo).toBeNull();
    const view = sliceView(s.run.id, 1);
    await deps.db.update(slices).set({ demo: view }).where(eq(slices.id, s.ids.get(1)!));
    expect((await get()).run.demo).toEqual(view);
  });
});

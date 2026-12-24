import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  githubConnections,
  notifications,
  runEvents,
  runRepos,
  runs,
  sliceRepos,
  slices,
  withTx,
} from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import { createTestDeps, runJobsUntilIdle, type TestDeps } from '../../../test/helpers.js';
import { FOUR_SLICES, git, seedSlicedRun, writeFilesForTest, type SliceDef } from '../../../test/sliced-run.js';
import { githubUnavailable } from '../../providers/github/http.js';
import { isHoursRefunded, seedHours } from '../../../test/usage.js';
import { getRunDetail, headBranchFor, PROGRESS_EVENT } from '../runs/service.js';
import { toApiId } from '@graph-execution-cloud/shared';
import { checkSteps } from '../deadlines/watchdog.js';
import { resumePublishingForRun } from './github-hold.js';
import {
  PUBLISH_RETRYING_PROGRESS,
  publishQueue,
  publishSliceJob,
  runDuePublishRetries,
  settlePublishedRun,
  withStackSection,
} from './slice-publish.js';

let deps: TestDeps;
let tmp: string;
beforeAll(async () => {
  deps = await createTestDeps();
  tmp = mkdtempSync(join(tmpdir(), 'gx-slice-publish-'));
});
afterAll(async () => {
  await deps?.close();
  rmSync(tmp, { recursive: true, force: true });
});

type Seeded = Awaited<ReturnType<typeof seedSlicedRun>>;

const runRow = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;
const notified = async (userId: string, kind: 'pr_ready' | 'run_partial') =>
  (
    await deps.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, userId), eq(notifications.kind, kind)))
  ).map((x) => x.text);
const rowsOf = async (s: Seeded) => {
  const rows = await deps.db.select().from(sliceRepos).where(eq(sliceRepos.runRepoId, s.rr.id));
  return (seq: number) => rows.find((r) => r.sliceId === s.ids.get(seq))!;
};
const queued = async (runId: string) =>
  (
    await deps.pool.query<{ task_identifier: string; key: string | null }>(
      `select task_identifier, key from graphile_worker.jobs where queue_name = $1 order by id`,
      [publishQueue(runId)],
    )
  ).rows.map((r) => [r.task_identifier, r.key]);
/** Runs the run's queued `publish_slice` jobs, as the worker would. */
const drain = () => runJobsUntilIdle(deps, { only: ['publish_slice'] });

describe('publishSlice: a one-slice run is a plain run', () => {
  const ONE: SliceDef[] = [
    {
      seq: 1,
      title: 'Everything',
      state: 'passed',
      parent: null,
      tasks: [
        { title: 'Add the cart', state: 'merged' },
        { title: 'Add checkout', state: 'merged' },
      ],
      files: { 'src/cart.ts': 'export const cart = 1;\n' },
    },
  ];

  it('pushes gx/<run id> and opens a Ready PR with no slice wording, sends one pr_ready and ends the run done', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE });
    await s.sliceBundle(1);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);

    const prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => [p.head, p.base, p.draft, p.title])).toEqual([
      [headBranchFor(s.run.id), 'main', false, 'Shop'],
    ]);
    const body = prs[0]!.body;
    for (const word of ['Slice', 'slice', '(1/1)', '## Stack', 'This is a draft'])
      expect(body).not.toContain(word);
    expect(body).toContain('**Shop**');
    expect(await s.rev(`${headBranchFor(s.run.id)}^`)).toBe(s.base);
    expect(
      (await git(['--git-dir', s.bare, 'log', '-1', '--format=%B', headBranchFor(s.run.id)])).trim(),
    ).toBe('Shop\n\n- #1 Add the cart\n- #2 Add checkout');
    // No branch named after the slice.
    expect(await deps.fakes.github.branchSha(s.api, s.bundleRef(1))).toBeNull();
    // The PR is the run repo's too (run page, `get_run_status`).
    const [rr] = await deps.db.select().from(runRepos).where(eq(runRepos.id, s.rr.id));
    expect(rr).toMatchObject({ prNumber: prs[0]!.number, prState: 'ready' });

    expect(await notified(s.user.id, 'pr_ready')).toEqual([
      `Shop: the pull request on ${s.api} is ready for review.`,
    ]);
    const run = await runRow(s.run.id);
    expect(run.status).toBe('done');
    expect(run.endReason).toBeNull();

    // Publishing again changes nothing and notifies nobody again.
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    expect(deps.fakes.github.pullRequests(s.api)).toHaveLength(1);
    expect(await notified(s.user.id, 'pr_ready')).toHaveLength(1);
  });

  it('puts the stored review_results in the PR body', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE });
    const result = (name: string) => ({
      id: name,
      name,
      block: 'advice' as const,
      status: 'reviewed' as const,
      summary: null,
      findings: [
        {
          id: 'f1',
          severity: 'minor' as const,
          file: 'src/cart.ts',
          line: 3,
          description: `${name} note`,
        },
      ],
    });
    await deps.db
      .update(runRepos)
      .set({ reviewResults: [result('RunLevel')] })
      .where(eq(runRepos.id, s.rr.id));
    await s.sliceBundle(1);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    const body = deps.fakes.github.pullRequests(s.api)[0]!.body;
    expect(body).toContain('## Reviews');
    expect(body).toContain('- [minor] src/cart.ts:3: RunLevel note');
  });

  it('a cancel ends the run cancelled after publishing, with no notification', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE });
    await deps.db
      .update(runs)
      .set({ cancelRequestedAt: deps.clock.now() })
      .where(eq(runs.id, s.run.id));
    await s.sliceBundle(1);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    expect(deps.fakes.github.pullRequests(s.api)).toHaveLength(1);
    const run = await runRow(s.run.id);
    expect(run).toMatchObject({ status: 'cancelled', endReason: 'user_cancelled' });
    expect(await notified(s.user.id, 'run_partial')).toEqual([]);
  });
});

describe('publishSlice: a stacked run', () => {
  const TWO: SliceDef[] = [
    {
      seq: 1,
      title: 'Cart',
      state: 'passed',
      parent: null,
      tasks: [{ title: 'Add the cart', state: 'merged' }],
      files: { 'src/cart.ts': 'export const cart = 1;\n' },
    },
    {
      seq: 2,
      title: 'Checkout',
      state: 'passed',
      parent: 1,
      tasks: [{ title: 'Add checkout', state: 'merged' }],
      files: { 'src/checkout.ts': 'export const checkout = 1;\n' },
    },
  ];

  it('slice 2’s PR targets gx/<run>-s1 and both PRs’ Stack sections list both PRs; the run ends done', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: TWO });
    await s.sliceBundle(1);
    await s.sliceBundle(2);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    // Slice 2 waited for its parent: queued again in the run's publish queue.
    expect(await queued(s.run.id)).toContainEqual([
      'publish_slice',
      `publish_slice:${s.run.id}:2`,
    ]);
    expect((await runRow(s.run.id)).status).toBe('opening_prs');
    await drain();

    const prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => [p.head, p.base, p.draft, p.title])).toEqual([
      [`${headBranchFor(s.run.id)}-s1`, 'main', false, 'Shop (1/2): Cart'],
      [`${headBranchFor(s.run.id)}-s2`, `${headBranchFor(s.run.id)}-s1`, false, 'Shop (2/2): Checkout'],
    ]);
    expect(await s.rev(`${s.branch(2)}^`)).toBe(await s.rev(s.branch(1)));
    for (const p of prs) {
      expect(p.body.startsWith('## Stack\n')).toBe(true);
      for (const q of prs) expect(p.body).toContain(`[#${q.number}](${q.htmlUrl})`);
    }
    expect(await notified(s.user.id, 'pr_ready')).toHaveLength(2);
    expect((await runRow(s.run.id)).status).toBe('done');
  });

  it('a title over GitHub’s 256 characters is cut on the PR', async () => {
    const [first, second] = TWO;
    const s = await seedSlicedRun(deps, tmp, {
      slices: [{ ...first!, title: 'A cart for everyone '.repeat(15).trim() }, second!],
    });
    await s.sliceBundle(1);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    const [pr] = deps.fakes.github.pullRequests(s.api);
    expect(pr!.title.length).toBeLessThanOrEqual(256);
    expect(pr!.title).toMatch(/^Shop \(1\/2\): A cart for everyone .*…$/);
  });

  it('the run stays running while a slice still builds', async () => {
    const s = await seedSlicedRun(deps, tmp, {
      status: 'running',
      slices: [TWO[0]!, { ...TWO[1]!, state: 'running' }],
    });
    await s.sliceBundle(1);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    expect(deps.fakes.github.pullRequests(s.api)).toHaveLength(1);
    expect((await runRow(s.run.id)).status).toBe('running');
    // Even from `opening_prs` (a cancel), nothing ends while a slice builds.
    await deps.db.update(runs).set({ status: 'opening_prs' }).where(eq(runs.id, s.run.id));
    await withTx(deps.db, (tx) => settlePublishedRun(tx, deps, s.run.id));
    expect((await runRow(s.run.id)).status).toBe('opening_prs');
  });
});

describe('publishSlice: a failed slice', () => {
  it('opens one draft PR with its merged tasks and why, lists its child as skipped, and ends the run partial', async () => {
    const s = await seedSlicedRun(deps, tmp, {
      slices: [
        {
          seq: 1,
          title: 'Cart',
          state: 'failed',
          parent: null,
          failureReason: 'Task #2 failed its checks.',
          tasks: [
            { title: 'Add the cart', state: 'merged' },
            { title: 'Add the cart total', state: 'not_done' },
          ],
          files: { 'src/cart.ts': 'export const cart = 1;\n' },
        },
        {
          seq: 2,
          title: 'Coupons',
          state: 'skipped',
          parent: 1,
          tasks: [{ title: 'Add coupons', state: 'not_done' }],
        },
      ],
    });
    await s.sliceBundle(1);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);

    const prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => [p.head, p.base, p.draft])).toEqual([[s.branch(1), 'main', true]]);
    const body = prs[0]!.body;
    expect(body).toContain('This is a draft');
    expect(body).toContain('Task #2 failed its checks.');
    expect(body).toContain('- #1 Add the cart: Done');
    expect(body).toContain('- #2 Add the cart total: Not done');
    expect(body).toContain('2. Coupons: skipped, no PR');
    expect(body).toContain('Skipped: slice 2 (Coupons), because slice 1 failed.');
    expect((await rowsOf(s))(1)).toMatchObject({ prState: 'draft', publishState: 'published' });
    expect(await deps.fakes.github.branchSha(s.api, s.branch(2))).toBeNull();

    const run = await runRow(s.run.id);
    expect(run.status).toBe('partial');
    expect(await notified(s.user.id, 'pr_ready')).toEqual([]);
    expect(await notified(s.user.id, 'run_partial')).toEqual([
      "Shop ended partly done: 1 pull request. Slice 1 didn't finish.",
    ]);
  });
});

describe('publish_slice: each slice’s PR opens when it passes (run-retry PRD §7.8)', () => {
  it('opens a passed slice’s Ready PR while the run builds; a child waits for its parent, then stacks on its branch', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: FOUR_SLICES(true), status: 'running' });
    await s.sliceBundle(1);
    await s.sliceBundle(2);

    // The child first: its parent isn't published yet, so it waits.
    await publishSliceJob({ runId: s.run.id, sliceSeq: 2 }, deps);
    expect(deps.fakes.github.pullRequests(s.api)).toEqual([]);
    expect((await rowsOf(s))(2).publishState).toBe('pending');

    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    let prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => [p.head, p.base, p.draft])).toEqual([[s.branch(1), 'main', false]]);
    expect((await rowsOf(s))(1)).toMatchObject({
      publishState: 'published',
      prState: 'ready',
      prNumber: prs[0]!.number,
      pushedSha: await s.rev(s.branch(1)),
      baseRef: 'main',
    });
    expect(await s.rev(`${s.branch(1)}^`)).toBe(s.base);
    expect(await queued(s.run.id)).toContainEqual([
      'publish_slice',
      `publish_slice:${s.run.id}:2`,
    ]);

    await publishSliceJob({ runId: s.run.id, sliceSeq: 2 }, deps);
    prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => [p.head, p.base, p.draft])).toEqual([
      [s.branch(1), 'main', false],
      [s.branch(2), s.branch(1), false],
    ]);
    // Slice 2's commit holds only its own change, filtered, with the slice's commit message.
    const files = (
      await git(['--git-dir', s.bare, 'diff', '--name-only', s.branch(1), s.branch(2)])
    )
      .trim()
      .split('\n');
    expect(files).toEqual(['src/checkout.ts']);
    expect(
      (await git(['--git-dir', s.bare, 'log', '-1', '--format=%B', s.branch(2)])).trim(),
    ).toBe('Shop (2/4): Checkout\n\n- #2 Add checkout');
    expect((await rowsOf(s))(2)).toMatchObject({ publishState: 'published', baseRef: s.branch(1) });
    for (const p of prs) {
      expect(p.body.startsWith('## Stack\n')).toBe(true);
      for (const q of prs) expect(p.body).toContain(`[#${q.number}](${q.htmlUrl})`);
      expect(p.body).not.toContain('This is a draft');
    }
    // The run goes on building; nothing is pushed to the run's own branch.
    expect((await runRow(s.run.id)).status).toBe('running');
    expect(await deps.fakes.github.branchSha(s.api, headBranchFor(s.run.id))).toBeNull();
    // Publishing again changes nothing.
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    expect(deps.fakes.github.pullRequests(s.api)).toHaveLength(2);
  });

  it('Ready PRs for passed slices, a draft for the failed one, none for the skipped one; the run ends partial', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: FOUR_SLICES() });
    for (const seq of [1, 2, 4]) await s.sliceBundle(seq);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    await drain();
    const prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => [p.head, p.draft, p.title]).sort()).toEqual(
      [
        [s.branch(1), false, 'Shop (1/4): Cart'],
        [s.branch(2), true, 'Shop (2/4): Checkout'],
        [s.branch(4), false, 'Shop (4/4): Receipts'],
      ].sort(),
    );
    expect(await deps.fakes.github.branchSha(s.api, s.branch(3))).toBeNull();
    for (const p of prs)
      for (const q of prs) expect(p.body).toContain(`[#${q.number}](${q.htmlUrl})`);
    expect((await runRow(s.run.id)).status).toBe('partial');
    expect(await notified(s.user.id, 'pr_ready')).toHaveLength(2);
    expect(await notified(s.user.id, 'run_partial')).toEqual([
      "Shop ended partly done: 3 pull requests. Slice 2 didn't finish.",
    ]);
  });

  it('a 401 leaves the slice waiting for GitHub and the run building; reconnecting queues it again', async () => {
    const s = await seedSlicedRun(deps, tmp, { status: 'running' });
    await s.sliceBundle(1);
    deps.fakes.github.revokeToken(s.gh.token);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    expect(deps.fakes.github.pullRequests(s.api)).toEqual([]);
    expect((await rowsOf(s))(1).publishState).toBe('waiting_for_github');
    const run = await runRow(s.run.id);
    expect(run.status).toBe('running');
    expect(run.githubBlockedAt).not.toBeNull();
    // No `github_needed` while other slices build: it goes out once the run waits for GitHub.
    expect(
      await deps.db
        .select()
        .from(notifications)
        .where(and(eq(notifications.userId, s.user.id), eq(notifications.kind, 'github_needed'))),
    ).toEqual([]);
    const [conn] = await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, s.user.id));
    expect(conn!.status).toBe('revoked');

    await withTx(deps.db, (tx) => resumePublishingForRun(tx, deps, s.run.id));
    expect((await rowsOf(s))(1).publishState).toBe('pending');
    expect((await runRow(s.run.id)).githubBlockedAt).toBeNull();
    expect((await queued(s.run.id)).map(([t]) => t)).toContain('publish_slice');
  });

  it('a slice waiting for GitHub at the end holds the run', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: FOUR_SLICES(true) });
    await s.sliceBundle(1);
    await deps.db
      .update(sliceRepos)
      .set({ publishState: 'waiting_for_github' })
      .where(eq(sliceRepos.headBranch, s.branch(1)));
    await withTx(deps.db, (tx) => settlePublishedRun(tx, deps, s.run.id));
    const run = await runRow(s.run.id);
    expect(run.status).toBe('waiting_for_github');
    expect(run.githubHoldUntil).not.toBeNull();
    expect(deps.fakes.github.pullRequests(s.api)).toEqual([]);
  });
});

/* ---------------- GitHub errors (run redesign R12, task 18) ---------------- */

const MIN = 60_000;
const ONE_SLICE: SliceDef[] = [
  {
    seq: 1,
    title: 'Everything',
    state: 'passed',
    parent: null,
    tasks: [{ title: 'Add the cart', state: 'merged' }],
    files: { 'src/cart.ts': 'export const cart = 1;\n' },
  },
];

/** Takes the run's queued retry of `publish_slice` off the queue, as the worker would: its key and wait. */
async function takeRetry(runId: string, seq = 1) {
  const { rows } = await deps.pool.query<{ key: string; due_at: string; real_wait_ms: number }>(
    `delete from graphile_worker._private_jobs j using graphile_worker._private_tasks t
     where t.id = j.task_id and t.identifier = 'publish_slice' and j.key like $1
     returning j.key, j.payload->>'dueAt' as due_at,
       (extract(epoch from (j.run_at - now())) * 1000)::float8 as real_wait_ms`,
    [`publish_slice:${runId}:${seq}:retry%`],
  );
  return rows.map((r) => {
    const waitMs = new Date(r.due_at).getTime() - deps.clock.now().getTime();
    // Queued on real time too, the same wait.
    expect(Math.abs(r.real_wait_ms - waitMs)).toBeLessThan(5_000);
    return { key: r.key, waitMs };
  });
}

/** The `ops_alert` checks logged for `runId` while `fn` runs. */
async function alertsDuring(runId: string, fn: () => Promise<void>) {
  const spy = vi.spyOn(deps.logger, 'error');
  try {
    await fn();
    return spy.mock.calls
      .map(([o]) => o as { event?: string; check?: string; runId?: string })
      .filter((o) => o.event === 'ops_alert' && o.runId === runId)
      .map((o) => o.check);
  } finally {
    spy.mockRestore();
  }
}

const charge = (s: Seeded) => seedHours(deps, s.run, 3600_000, '2026-11-19');

describe('publish_slice: GitHub having trouble (5xx, 429, network)', () => {
  afterEach(() => deps.fakes.github.failPushes(0, 502));

  it('3 × 502: retrying with waits of 1, 2 and 4 minutes, then published and the run done', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE_SLICE });
    await s.sliceBundle(1);
    deps.fakes.github.failPushes(3, 502);
    const first = deps.clock.now();
    const waits: number[] = [];
    for (let i = 1; i <= 3; i++) {
      // Resolves: the job reschedules itself, Graphile doesn't retry it.
      await expect(publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps)).resolves.toBeUndefined();
      const row = (await rowsOf(s))(1);
      expect(row).toMatchObject({ publishState: 'retrying', publishRetries: i });
      expect(row.publishFailingSince).toEqual(first);
      expect(row.publishError).toContain('502');
      expect(row.publishError).not.toContain(s.gh.token);
      const jobs = await takeRetry(s.run.id);
      expect(jobs.map((j) => j.key)).toEqual([`publish_slice:${s.run.id}:1:retry${i}`]);
      waits.push(jobs[0]!.waitMs);
      expect((await runRow(s.run.id)).status).toBe('opening_prs');
      expect(deps.fakes.github.pullRequests(s.api)).toEqual([]);
      deps.clock.advance(jobs[0]!.waitMs);
    }
    expect(waits).toEqual([1 * MIN, 2 * MIN, 4 * MIN]);
    // One progress line, from the first retry: the run page fetches the run and shows the banner.
    const progress = await deps.db
      .select({ data: runEvents.data })
      .from(runEvents)
      .where(and(eq(runEvents.runId, s.run.id), eq(runEvents.type, PROGRESS_EVENT)));
    expect(
      progress.filter((e) => (e.data as { message?: string }).message === PUBLISH_RETRYING_PROGRESS),
    ).toHaveLength(1);

    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    const row = (await rowsOf(s))(1);
    expect(row).toMatchObject({ publishState: 'published', publishFailingSince: null, publishRetries: 0 });
    expect(deps.fakes.github.pullRequests(s.api)).toHaveLength(1);
    expect((await runRow(s.run.id)).status).toBe('done');
  });

  it('a retry queued on real time runs once its wait passed on deps.clock (the watchdog)', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE_SLICE });
    await s.sliceBundle(1);
    deps.fakes.github.failPushes(1, 502);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    const due = async () => {
      const { rows } = await deps.pool.query<{ due: boolean }>(
        `select j.run_at <= now() as due from graphile_worker._private_jobs j
         where j.key = $1`,
        [`publish_slice:${s.run.id}:1:retry1`],
      );
      return rows[0]?.due;
    };
    expect(await due()).toBe(false);
    expect(await runDuePublishRetries(deps)).toBe(0);
    expect(await due()).toBe(false);
    deps.clock.advance(MIN);
    expect(await runDuePublishRetries(deps)).toBe(1);
    expect(await due()).toBe(true);
    await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    expect((await rowsOf(s))(1).publishState).toBe('published');
    expect((await runRow(s.run.id)).status).toBe('done');
  });

  it('the watchdog’s 6 h opening_prs deadline leaves a retrying publish alone, and else uses the same rule', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE_SLICE });
    await charge(s);
    await s.sliceBundle(1);
    await deps.db
      .update(runs)
      .set({ stepStartedAt: new Date(deps.clock.now().getTime() - 7 * 60 * MIN) })
      .where(eq(runs.id, s.run.id));
    const id = (await rowsOf(s))(1).id;
    await deps.db.update(sliceRepos).set({ publishState: 'retrying' }).where(eq(sliceRepos.id, id));
    expect(await alertsDuring(s.run.id, () => checkSteps(deps))).toEqual([]);
    expect((await runRow(s.run.id)).status).toBe('opening_prs');

    await deps.db.update(sliceRepos).set({ publishState: 'pending' }).where(eq(sliceRepos.id, id));
    const alerts = await alertsDuring(s.run.id, () => checkSteps(deps));
    expect(alerts.filter((a) => a === 'opening_prs_deadline')).toHaveLength(1);
    expect(await runRow(s.run.id)).toMatchObject({ status: 'failed', endKind: 'ours' });
    expect(await isHoursRefunded(deps, s.run.id)).toBe(true);
  });

  it('a publish that fails for good on its last attempt ends the run failed, refunded, at once', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE_SLICE });
    await charge(s);
    await s.sliceBundle(1);
    const spy = vi
      .spyOn(deps.github, 'createPullRequest')
      .mockRejectedValue(new Error('Validation failed (422)'));
    try {
      await expect(
        publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps, { attempts: 1, maxAttempts: 5 }),
      ).rejects.toThrow('Validation failed');
      expect((await runRow(s.run.id)).status).toBe('opening_prs');
      await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps, { attempts: 5, maxAttempts: 5 });
    } finally {
      spy.mockRestore();
    }
    expect((await rowsOf(s))(1).publishState).toBe('failed');
    expect(await runRow(s.run.id)).toMatchObject({
      status: 'failed',
      endReason: 'internal_error',
      endKind: 'ours',
    });
    expect(await isHoursRefunded(deps, s.run.id)).toBe(true);
  });

  it('giving up after another slice was published ends the run partial, ours, refunded', async () => {
    const s = await seedSlicedRun(deps, tmp, {
      slices: [
        ONE_SLICE[0]!,
        {
          seq: 2,
          title: 'Checkout',
          state: 'passed',
          parent: 1,
          tasks: [{ title: 'Add checkout', state: 'merged' }],
          files: { 'src/checkout.ts': 'export const checkout = 1;\n' },
        },
      ],
    });
    await charge(s);
    await s.sliceBundle(1);
    await s.sliceBundle(2);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    expect(deps.fakes.github.pullRequests(s.api)).toHaveLength(1);
    // Slice 2 (queued by slice 1) has been failing for 6 h already.
    await deps.db
      .update(sliceRepos)
      .set({
        publishState: 'retrying',
        publishRetries: 15,
        publishFailingSince: new Date(deps.clock.now().getTime() - 331 * MIN),
      })
      .where(eq(sliceRepos.id, (await rowsOf(s))(2).id));
    deps.fakes.github.failPushes(1, 503);
    const alerts = await alertsDuring(s.run.id, async () => {
      await publishSliceJob({ runId: s.run.id, sliceSeq: 2 }, deps);
      await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    });
    expect(alerts.filter((a) => a === 'opening_prs_deadline')).toHaveLength(1);
    expect((await rowsOf(s))(2).publishState).toBe('failed');
    expect(await runRow(s.run.id)).toMatchObject({ status: 'partial', endKind: 'ours' });
    expect(await isHoursRefunded(deps, s.run.id)).toBe(true);
  });
});

describe('publish_slice: a parent that gives up', () => {
  afterEach(() => deps.fakes.github.failPushes(0, 502));

  it('queues the child that waited for it; the run ends with one opening_prs_deadline alert', async () => {
    const s = await seedSlicedRun(deps, tmp, {
      slices: [
        ONE_SLICE[0]!,
        {
          seq: 2,
          title: 'Checkout',
          state: 'passed',
          parent: 1,
          tasks: [{ title: 'Add checkout', state: 'merged' }],
          files: { 'src/checkout.ts': 'export const checkout = 1;\n' },
        },
      ],
    });
    await charge(s);
    await s.sliceBundle(1);
    await s.sliceBundle(2);
    // Slice 1 has been failing for 6 h; slice 2 waits for it.
    await deps.db
      .update(sliceRepos)
      .set({
        publishState: 'retrying',
        publishRetries: 15,
        publishFailingSince: new Date(deps.clock.now().getTime() - 331 * MIN),
      })
      .where(eq(sliceRepos.id, (await rowsOf(s))(1).id));
    await publishSliceJob({ runId: s.run.id, sliceSeq: 2 }, deps);
    expect((await rowsOf(s))(2).publishState).toBe('pending');
    deps.fakes.github.failPushes(1, 503);
    const alerts = await alertsDuring(s.run.id, async () => {
      await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
      await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    });
    expect(alerts.filter((a) => a === 'opening_prs_deadline')).toHaveLength(1);
    expect((await rowsOf(s))(1).publishState).toBe('failed');
    expect((await rowsOf(s))(2).publishState).toBe('published');
    expect(await runRow(s.run.id)).toMatchObject({ status: 'partial', endKind: 'ours' });
    expect(await isHoursRefunded(deps, s.run.id)).toBe(true);
  });
});

describe('publish_slice: a branch someone else pushed to', () => {
  const note = (branch: string) =>
    `The branch \`${branch}\` was changed by someone else, so this is a separate pull request.`;

  it('opens a new PR on gx/<run>-2 after a re-publish; the old branch keeps the commit, nothing is force-pushed', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE_SLICE, status: 'running' });
    const branch = headBranchFor(s.run.id);
    await s.sliceBundle(1);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    expect(deps.fakes.github.pullRequests(s.api).map((p) => p.head)).toEqual([branch]);

    const foreign = (await deps.fakes.github.pushCommit({
      repo: s.api,
      branch,
      message: 'manual edit',
    }))!;
    // Published again (as after a resume).
    await deps.db
      .update(sliceRepos)
      .set({ publishState: 'pending' })
      .where(eq(sliceRepos.id, (await rowsOf(s))(1).id));
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);

    expect(await deps.fakes.github.branchSha(s.api, branch)).toBe(foreign);
    const prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => [p.head, p.base])).toEqual([
      [branch, 'main'],
      [`${branch}-2`, 'main'],
    ]);
    expect(prs[1]!.body.startsWith(`${note(branch)}\n\n`)).toBe(true);
    expect(prs[0]!.body).not.toContain('someone else');
    const row = (await rowsOf(s))(1);
    expect(row).toMatchObject({
      headBranch: `${branch}-2`,
      replacedBranch: branch,
      prNumber: prs[1]!.number,
      publishState: 'published',
    });
    expect(await s.rev(`${branch}-2^`)).toBe(s.base);
    // The run reports the branch its PR is on now.
    const detail = await getRunDetail(deps, s.user.id, toApiId('run', s.run.id));
    expect(detail.prs.map((p) => [p.number, p.headBranch])).toEqual([[prs[1]!.number, `${branch}-2`]]);
    expect(detail.repos[0]!.headBranch).toBe(`${branch}-2`);
  });

  it('a foreign commit before the first push: the next free gx/<run>-<n>; the note stays at the end of the run', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE_SLICE });
    const branch = headBranchFor(s.run.id);
    const a = await deps.fakes.github.commit(s.api, branch, { 'x.txt': 'x\n' }, 'someone');
    const b = await deps.fakes.github.commit(s.api, `${branch}-2`, { 'y.txt': 'y\n' }, 'someone');
    await s.sliceBundle(1);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    expect(await deps.fakes.github.branchSha(s.api, branch)).toBe(a);
    expect(await deps.fakes.github.branchSha(s.api, `${branch}-2`)).toBe(b);
    const prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => p.head)).toEqual([`${branch}-3`]);
    // The run ended done, its description written again: the note is still first.
    expect((await runRow(s.run.id)).status).toBe('done');
    expect(prs[0]!.body.startsWith(`${note(branch)}\n\n`)).toBe(true);
  });
});

describe('publish_slice: the PR was merged or closed', () => {
  const files = async (s: Seeded, a: string, b: string) =>
    (await git(['--git-dir', s.bare, 'diff', '--name-only', `${a}...${b}`])).trim().split('\n');
  /** A draft PR (as a cancel leaves it), then the slice with one more file, ready to publish. */
  const withNewWork = async (state: 'merged' | 'closed') => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE_SLICE, status: 'running' });
    const setState = (state: 'failed' | 'passed') =>
      deps.db.update(slices).set({ state }).where(eq(slices.id, s.ids.get(1)!));
    await setState('failed');
    await s.sliceBundle(1);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    const branch = headBranchFor(s.run.id);
    const old = (await rowsOf(s))(1);
    if (state === 'merged')
      await git(['--git-dir', s.bare, 'update-ref', 'refs/heads/main', old.pushedSha!]);
    deps.fakes.github.setPullRequestState(s.api, old.prNumber!, state);
    await git(['checkout', '--quiet', s.bundleRef(1)], s.work);
    writeFilesForTest(s.work, { 'src/new.ts': 'export const fresh = 1;\n' });
    await git(['add', '-A'], s.work);
    await git(['commit', '--quiet', '-m', 'More work'], s.work);
    await setState('passed');
    await deps.db.update(runs).set({ status: 'opening_prs' }).where(eq(runs.id, s.run.id));
    await s.sliceBundle(1);
    return { s, branch, old };
  };

  it.each([
    ['merged', false],
    ['merged', true],
    ['closed', false],
    ['closed', true],
  ] as const)('%s (branch deleted: %s): the new work gets a new PR on gx/<run>-2', async (state, deleted) => {
    const { s, branch, old } = await withNewWork(state);
    if (deleted) await git(['--git-dir', s.bare, 'update-ref', '-d', `refs/heads/${branch}`]);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);

    const prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => [p.head, p.base, p.state, p.draft])).toEqual([
      [branch, 'main', 'closed', true],
      [`${branch}-2`, 'main', 'open', false],
    ]);
    expect((await runRow(s.run.id)).status).toBe('done');
    // Still first after the last rewrite of the descriptions.
    expect(
      prs[1]!.body.startsWith(
        `Pull request #${old.prNumber} was already ${state}, so this is a separate pull request.\n\n`,
      ),
    ).toBe(true);
    // Nothing more on the old branch; a merged PR's changes aren't proposed again.
    expect(await deps.fakes.github.branchSha(s.api, branch)).toBe(deleted ? null : old.pushedSha);
    expect(await files(s, 'main', `${branch}-2`)).toEqual(
      state === 'merged' ? ['src/new.ts'] : ['src/cart.ts', 'src/new.ts'],
    );
    expect((await rowsOf(s))(1)).toMatchObject({
      headBranch: `${branch}-2`,
      replacedBranch: branch,
      prNumber: prs[1]!.number,
      prState: 'ready',
    });
    const detail = await getRunDetail(deps, s.user.id, toApiId('run', s.run.id));
    expect(detail.prs.map((p) => [p.number, p.headBranch])).toEqual([[prs[1]!.number, `${branch}-2`]]);
  });

  it('GitHub fails after the push: the retry opens the PR on the same new branch', async () => {
    const { s, branch, old } = await withNewWork('merged');
    const create = vi
      .spyOn(deps.github, 'createPullRequest')
      .mockRejectedValueOnce(githubUnavailable(502));
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    create.mockRestore();
    expect(deps.fakes.github.pullRequests(s.api)).toHaveLength(1);
    deps.clock.advance(MIN);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    const prs = deps.fakes.github.pullRequests(s.api);
    expect(prs.map((p) => p.head)).toEqual([branch, `${branch}-2`]);
    expect(prs[1]!.body).toContain(`Pull request #${old.prNumber} was already merged`);
  });

  it('a merged PR with all of the work stays the slice’s PR, with no pr_ready', async () => {
    const s = await seedSlicedRun(deps, tmp, { slices: ONE_SLICE, status: 'running' });
    await s.sliceBundle(1);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    const old = (await rowsOf(s))(1);
    deps.fakes.github.setPullRequestState(s.api, old.prNumber!, 'merged');
    const before = await notified(s.user.id, 'pr_ready');
    await deps.db.update(runs).set({ status: 'opening_prs' }).where(eq(runs.id, s.run.id));
    await deps.db.update(sliceRepos).set({ publishState: 'pending' }).where(eq(sliceRepos.id, old.id));
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    expect(deps.fakes.github.pullRequests(s.api)).toHaveLength(1);
    expect((await rowsOf(s))(1)).toMatchObject({
      headBranch: headBranchFor(s.run.id),
      prNumber: old.prNumber,
      publishState: 'published',
    });
    expect(await notified(s.user.id, 'pr_ready')).toEqual(before);
    expect((await runRow(s.run.id)).status).toBe('done');
  });

  it('a slice published after its parent’s PR was merged targets the base branch', async () => {
    const s = await seedSlicedRun(deps, tmp, {
      slices: FOUR_SLICES(true).slice(0, 2),
      status: 'running',
    });
    await s.sliceBundle(1);
    await s.sliceBundle(2);
    await publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps);
    deps.fakes.github.setPullRequestState(s.api, (await rowsOf(s))(1).prNumber!, 'merged');
    await publishSliceJob({ runId: s.run.id, sliceSeq: 2 }, deps);
    expect(deps.fakes.github.pullRequests(s.api).map((p) => [p.head, p.base])).toEqual([
      [s.branch(1), 'main'],
      [s.branch(2), 'main'],
    ]);
    // Still on top of the parent's commit, so its own change stays its own commit.
    expect(await s.rev(`${s.branch(2)}^`)).toBe(await s.rev(s.branch(1)));
  });
});

/** A kept slice's PR on a continuation (stacked-slices PRD §7.9): only its Stack section changes. */
describe('withStackSection', () => {
  const rest = '## Summary\n\n**Shop (2/3): Receipts**\n\nReceipts.\n\n## Tasks\n\n- #3 Add receipts: Done\n';
  const oldStack = [
    '## Stack',
    '',
    '- 1. Cart: [#1](u1), failed (draft)',
    '  - 3. Checkout: skipped, no PR',
    '- 2. Receipts: [#2](u2), passed **(this PR)**',
    '',
    'Merge the stack bottom-up: a PR listed under another one goes in after it.',
  ].join('\n');
  const newStack = [
    '## Stack',
    '',
    '- 1. Cart: [#1](u1), passed',
    '  - 3. Checkout: [#3](u3), passed',
    '- 2. Receipts: [#2](u2), passed **(this PR)**',
    '',
    'Merge the stack bottom-up: a PR listed under another one goes in after it.',
  ];

  it('replaces the Stack section and keeps the rest as it is', () => {
    expect(withStackSection(`${oldStack}\n\n${rest}`, newStack)).toBe(
      `${newStack.join('\n')}\n\n${rest}`,
    );
  });

  it('stops at a draft note after the Stack', () => {
    const body = `${oldStack}\n\n> **This is a draft.**\n\n${rest}`;
    expect(withStackSection(body, newStack)).toBe(
      `${newStack.join('\n')}\n\n> **This is a draft.**\n\n${rest}`,
    );
  });

  it('keeps a separate PR’s note first', () => {
    const note = 'The branch `gx/run_1-s1` was changed by someone else, so this is a separate pull request.';
    expect(withStackSection(`${note}\n\n## Stack\n\nold\n\n## Summary\n\nx\n`, ['## Stack', '', 'new'])).toBe(
      `${note}\n\n## Stack\n\nnew\n\n## Summary\n\nx\n`,
    );
  });

  it('puts the Stack first in a description without one', () => {
    expect(withStackSection(rest, newStack)).toBe(`${newStack.join('\n')}\n\n${rest}`);
  });
});

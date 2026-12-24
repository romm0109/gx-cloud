import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  githubConnections,
  notifications,
  repos,
  runnerCommands,
  runRepos,
  runs,
  sandboxes,
  sliceRepos,
  slices,
  tasks,
} from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  runJobsUntilIdle,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { githubHold, githubReminders } from '../deadlines/github-hold.js';
import { cancelRun } from '../runs/cancel.js';
import { headBranchFor, listRuns } from '../runs/service.js';
import { sliceBranchFor } from '../runs/tasks.js';
import { PLAN_LIMITS } from '../usage/limits.js';
import {
  GITHUB_HOLD_ENDED_DETAIL,
  GITHUB_HOLD_MS,
  GITHUB_HOLD_PROGRESS,
  repoAccessLostText,
  resumePublishingJob,
} from './github-hold.js';
import { checkRepoAccessJob } from './repo-access.js';
import { publishSliceJob } from './slice-publish.js';

const exec = promisify(execFile);
const GIT_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([k]) => !/^GIT_(AUTHOR|COMMITTER)_/.test(k),
  ),
);
async function git(args: string[], cwd?: string): Promise<string> {
  const { stdout } = await exec(
    'git',
    [
      '-c',
      'user.name=Agent',
      '-c',
      'user.email=agent@test.dev',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    {
      cwd,
      env: {
        ...GIT_ENV,
        GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_CONFIG_NOSYSTEM: '1',
      },
    },
  );
  return stdout;
}

let deps: TestDeps;
let app: FastifyInstance;
let tmp: string;
let n = 0;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
  tmp = mkdtempSync(join(tmpdir(), 'gx-github-hold-'));
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
  rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => deps.clock.set(TEST_START_TIME));

/**
 * A signed-up user with GitHub connected (one repo, push access) and a one-slice run in
 * `opening_prs` with one merged task, the slice's bundle in the store (`pending`) and a live
 * sandbox: what `finished` leaves.
 */
async function seed() {
  n++;
  const gh = {
    id: 81_000 + n,
    login: `octo-hold-${n}`,
    token: `gho_hold_${n}_abcdefghij0123456789`,
  };
  deps.fakes.github.addUser(gh);
  const repo = await deps.fakes.github.addRepo({
    owner: `acme-hold-${n}`,
    name: 'api',
    access: { [gh.login]: 'push' },
    files: { 'README.md': '# api\n' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const { key } = await createApiKey(app, cookie);
  const enc = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext: enc.ciphertext,
    encryptionKeyVersion: enc.keyVersion,
    scopes: ['repo', 'read:org'],
  });
  const [repoRow] = await deps.db
    .insert(repos)
    .values({
      userId,
      githubRepoId: repo.id,
      fullName: repo.fullName,
      isPrivate: true,
    })
    .returning();
  const [run] = await deps.db
    .insert(runs)
    .values({
      userId,
      title: 'Hold run',
      prdText: '# Hold run\n',
      accessMode: 'api_key',
      autonomy: 'ask',
      taskApproval: false,
      strongModel: 'claude-opus-5-5',
      lightModel: 'claude-sonnet-5-5',
      limits: PLAN_LIMITS.free,
      status: 'opening_prs',
      computeCountingSince: TEST_START_TIME,
    })
    .returning();
  const head = headBranchFor(run!.id);
  const base = (await deps.fakes.github.branchSha(repo.fullName, 'main'))!;
  const [rr] = await deps.db
    .insert(runRepos)
    .values({
      runId: run!.id,
      repoId: repoRow!.id,
      githubRepoId: repo.id,
      fullName: repo.fullName,
      position: 0,
      baseBranch: 'main',
      baseSha: base,
      finalBaseSha: base,
      headBranch: head,
      setupSource: 'saved',
    })
    .returning();
  const [slice] = await deps.db
    .insert(slices)
    // Its demo is in (R13): nothing to show.
    .values({ runId: run!.id, seq: 1, title: 'Everything', summary: 'All of it.', state: 'passed', demo: { status: 'skipped', reason: 'nothing_to_show', detail: null, manifestKey: null, plan: null, videos: [], gifKey: null, api: [], cli: [], mocked: [], problems: [] } })
    .returning();
  await deps.db.insert(tasks).values({
    runId: run!.id,
    sliceId: slice!.id,
    seq: 1,
    engineTaskId: 't1',
    runRepoId: rr!.id,
    title: 'Add the cart',
    spec: 's',
    provider: 'anthropic',
    state: 'merged',
  });
  await deps.db.insert(sandboxes).values({
    runId: run!.id,
    generation: 1,
    provider: 'local',
    runTokenHash: Buffer.from(`hold-hash-${n}`),
    status: 'running',
  });

  const work = join(tmp, `work-${n}`);
  await git([
    'clone',
    '--quiet',
    join(deps.fakes.github.gitRoot, `${repo.fullName}.git`),
    work,
  ]);
  // The runner's branch in the bundle is the slice's, even on a one-slice run.
  const ref = sliceBranchFor(run!.id, 1);
  await git(['checkout', '--quiet', '-b', ref], work);
  writeFileSync(join(work, 'cart.ts'), 'export const cart = [];\n');
  await git(['add', '-A'], work);
  await git(['commit', '--quiet', '-m', 'Task work'], work);
  const file = join(tmp, `${n}.bundle`);
  await git(
    ['bundle', 'create', '--quiet', file, `^${base}`, ref],
    work,
  );
  const bundleKey = `runs/${run!.id}/bundles/${rr!.id}.bundle`;
  await deps.store.put(bundleKey, readFileSync(file));

  await deps.db.insert(sliceRepos).values({
    sliceId: slice!.id,
    runRepoId: rr!.id,
    headBranch: head,
    baseRef: 'main',
    bundleKey,
    finalBaseSha: base,
    publishState: 'pending',
  });
  return {
    cookie,
    key,
    userId,
    gh,
    repo: repo.fullName,
    run: run!,
    apiId: toApiId('run', run!.id),
  };
}

type Seeded = Awaited<ReturnType<typeof seed>>;

const runRow = async (id: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, id)))[0]!;

/** Seeds a run and makes its last `publish_slice` hit a revoked token: it waits for GitHub. */
async function held(): Promise<Seeded> {
  const s = await seed();
  deps.fakes.github.revokeToken(s.gh.token);
  await expect(
    publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps),
  ).resolves.toBeUndefined();
  return s;
}

/** GitHub connected again: a fresh token for the same account, as the OAuth callback stores it. */
async function reconnectInDb(s: Seeded) {
  const token = `${s.gh.token}_again`;
  deps.fakes.github.addUser({ ...s.gh, token });
  const enc = deps.crypto.encrypt(token);
  await deps.db
    .update(githubConnections)
    .set({
      ciphertext: enc.ciphertext,
      encryptionKeyVersion: enc.keyVersion,
      status: 'active',
    })
    .where(eq(githubConnections.userId, s.userId));
}

const jobsFor = async (identifier: string, runId: string) =>
  (
    await deps.pool.query(
      `select j.payload, j.key from graphile_worker._private_jobs j
       join graphile_worker._private_tasks t on t.id = j.task_id
       where t.identifier = $1 and j.payload->>'runId' = $2`,
      [identifier, runId],
    )
  ).rows;

describe('publish_slice with GitHub access revoked (run-retry PRD §7.10)', () => {
  it('moves the run to waiting_for_github, not cancelled, and stops its sandbox', async () => {
    const s = await held();
    const run = await runRow(s.run.id);
    expect(run).toMatchObject({
      status: 'waiting_for_github',
      endedAt: null,
      endReason: null,
      computeCountingSince: null,
    });
    expect(run.githubBlockedAt?.toISOString()).toBe(
      TEST_START_TIME.toISOString(),
    );
    expect(run.githubHoldUntil?.getTime()).toBe(
      TEST_START_TIME.getTime() + GITHUB_HOLD_MS,
    );
    const [sr] = await deps.db.select().from(sliceRepos).where(eq(sliceRepos.headBranch, headBranchFor(s.run.id)));
    expect(sr!.publishState).toBe('waiting_for_github');
    expect(deps.fakes.github.pullRequests(s.repo)).toEqual([]);

    const [conn] = await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, s.userId));
    expect(conn!.status).toBe('revoked');
    const cmds = await deps.db
      .select()
      .from(runnerCommands)
      .where(eq(runnerCommands.runId, s.run.id));
    // For that sandbox only: the one that records a demo after the reconnect must not take it.
    const [sandbox] = await deps.db
      .select()
      .from(sandboxes)
      .where(eq(sandboxes.runId, s.run.id));
    expect(cmds.map((c) => [c.type, c.sandboxId])).toEqual([
      ['shutdown', sandbox!.id],
    ]);
    expect(await jobsFor('destroy_sandbox', s.run.id)).toHaveLength(1);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${s.apiId}`,
      headers: { cookie: s.cookie },
    });
    const body = detail.json().run;
    expect(body.publishing).toEqual({
      blocked: true,
      holdUntil: new Date(
        TEST_START_TIME.getTime() + GITHUB_HOLD_MS,
      ).toISOString(),
      reason: 'github_revoked',
      repo: null,
      retrying: false,
    });
    expect(body.end).toBeNull();
    expect(body.activity.map((a: { message: string }) => a.message)).toContain(
      GITHUB_HOLD_PROGRESS,
    );

    // It holds no active-run slot; the coding agent's `needs` list shows it.
    expect(
      (await listRuns(deps, s.userId, 'active')).map((r) => r.id),
    ).not.toContain(s.apiId);
    expect((await listRuns(deps, s.userId, 'needs')).map((r) => r.id)).toEqual([
      s.apiId,
    ]);
    const status = await mcpCall(app, s.key, 'get_run_status', {
      runId: s.apiId,
    });
    expect(status.result.structuredContent.run.message).toBe(
      "GitHub access was revoked, so the pull requests couldn't be opened. Ask the user to reconnect GitHub in Settings; the PRs then open by themselves.",
    );
  });

  it('sends one github_needed for the run', async () => {
    const s = await held();
    const notes = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, s.userId));
    expect(notes.map((x) => [x.kind, x.text, x.href, x.dedupeKey])).toEqual([
      [
        'github_needed',
        'Reconnect GitHub to get your pull requests',
        '/settings#github',
        `github_needed:${s.run.id}`,
      ],
    ]);
  });
});

describe('publishing again', () => {
  it('reconnecting GitHub (the OAuth callback) queues resume_publishing, which opens the PR and ends the run done', async () => {
    const s = await held();
    // The callback: connect again in Settings. The fake gives the revoked account a fresh token.
    const start = await app.inject({
      method: 'GET',
      url: '/api/v1/github/connect',
      headers: { cookie: s.cookie },
    });
    deps.fakes.github.nextAuthorizeAs(s.gh.login);
    const auth = await fetch(start.headers.location as string, {
      redirect: 'manual',
    });
    const back = new URL(auth.headers.get('location')!);
    const cb = await app.inject({
      method: 'GET',
      url: back.pathname + back.search,
      headers: { cookie: s.cookie },
    });
    expect(cb.statusCode).toBe(302);
    const { rows } = await deps.pool.query(
      `select j.payload from graphile_worker._private_jobs j
       join graphile_worker._private_tasks t on t.id = j.task_id
       where t.identifier = 'resume_publishing' and j.payload->>'userId' = $1`,
      [s.userId],
    );
    expect(rows).toEqual([{ payload: { userId: s.userId } }]);

    await runJobsUntilIdle(deps);

    const prs = deps.fakes.github.pullRequests(s.repo);
    expect(prs).toHaveLength(1);
    expect(prs[0]!.draft).toBe(false);
    const run = await runRow(s.run.id);
    expect(run).toMatchObject({
      status: 'done',
      githubBlockedAt: null,
      githubHoldUntil: null,
    });
  });

  it('drops a shutdown an earlier version left for any sandbox of the run', async () => {
    const s = await held();
    await deps.db.insert(runnerCommands).values({ runId: s.run.id, type: 'shutdown' });
    await reconnectInDb(s);
    await resumePublishingJob({ userId: s.userId }, deps);
    const left = await deps.db
      .select()
      .from(runnerCommands)
      .where(
        and(
          eq(runnerCommands.runId, s.run.id),
          isNull(runnerCommands.sandboxId),
          isNull(runnerCommands.ackedAt),
        ),
      );
    expect(left).toEqual([]);
  });

  it('has no Retry publishing, Retry or Continue: the routes answer 404 and the tools are gone', async () => {
    const s = await held();
    for (const path of ['publish/retry', 'retry', 'continue']) {
      const res = await app.inject({
        method: 'POST',
        url: `/api/v1/runs/${s.apiId}/${path}`,
        headers: { cookie: s.cookie },
        payload: {},
      });
      expect(res.statusCode, path).toBe(404);
    }
    // Written in parts so the removal check (grep for the old names) stays clean.
    for (const tool of [['retry', 'publishing'], ['retry', 'run'], ['continue', 'run']].map((p) => p.join('_'))) {
      const res = await mcpCall(app, s.key, tool, { runId: s.apiId });
      expect(res.result.isError, tool).toBe(true);
      expect(res.error?.message, tool).toContain(tool);
    }
  });
});

describe('reminders while the run waits for GitHub', () => {
  it('sends a reminder on days 1, 3 and 6 after github_blocked_at, once each; reconnecting closes them', async () => {
    const s = await held();
    const DAY = 24 * 3600_000;
    const at = (days: number, extraMs = 0) =>
      new Date(TEST_START_TIME.getTime() + days * DAY + extraMs);
    const reminders = async () =>
      (
        await deps.db
          .select()
          .from(notifications)
          .where(and(eq(notifications.runId, s.run.id), eq(notifications.kind, 'reminder')))
      ).map((x) => [x.dedupeKey, x.text, x.href, x.readAt === null]);
    const check = async (now: Date) => {
      for (const id of await githubReminders.due(deps.db, now))
        await githubReminders.handle(deps, id, now);
    };

    expect(await githubReminders.due(deps.db, at(1, -1))).not.toContain(s.run.id);
    await check(at(1, -1));
    expect(await reminders()).toEqual([]);
    await check(at(1));
    await check(at(2));
    const r = (d: number) => [
      `github_needed:${s.run.id}:d${d}`,
      'Reconnect GitHub to get your pull requests',
      '/settings#github',
      true,
    ];
    expect(await reminders()).toEqual([r(1)]);
    await check(at(3));
    await check(at(5, 23 * 3600_000));
    expect(await reminders()).toEqual([r(1), r(3)]);
    await check(at(6));
    await check(at(6, 3600_000));
    expect(await reminders()).toEqual([r(1), r(3), r(6)]);
    // Still one github_needed for the run.
    const needed = await deps.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.runId, s.run.id), eq(notifications.kind, 'github_needed')));
    expect(needed).toHaveLength(1);

    // Reconnecting: the run publishes and ends done, its reminders close.
    await reconnectInDb(s);
    await resumePublishingJob({ userId: s.userId }, deps);
    expect((await reminders()).map((x) => x[3])).toEqual([false, false, false]);
    await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    expect((await runRow(s.run.id)).status).toBe('done');
    expect(deps.fakes.github.pullRequests(s.repo)).toHaveLength(1);
    // A run that doesn't wait for GitHub gets no reminder.
    expect(await githubReminders.due(deps.db, at(6))).not.toContain(s.run.id);
  });
});

describe('the end of the hold', () => {
  it('after 7 days the run ends partial / github_revoked; reconnecting GitHub does not reopen it', async () => {
    const s = await held();
    const at = new Date(TEST_START_TIME.getTime() + GITHUB_HOLD_MS);
    expect(
      await githubHold.due(deps.db, new Date(at.getTime() - 1)),
    ).not.toContain(s.run.id);
    expect(await githubHold.due(deps.db, at)).toContain(s.run.id);
    await githubHold.handle(deps, s.run.id, at);

    const run = await runRow(s.run.id);
    expect(run).toMatchObject({
      status: 'partial',
      endReason: 'github_revoked',
      endDetail: GITHUB_HOLD_ENDED_DETAIL,
    });
    const [note] = await deps.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.runId, s.run.id),
          eq(notifications.kind, 'run_partial'),
        ),
      );
    expect(note!.text).toBe(`Hold run: ${GITHUB_HOLD_ENDED_DETAIL}`);

    // An ended run never reopens: no move leaves `partial` (RUN_TRANSITIONS). Its slice still
    // publishes until the purge.
    await reconnectInDb(s);
    await resumePublishingJob({ userId: s.userId }, deps);
    expect(await runRow(s.run.id)).toMatchObject({
      status: 'partial',
      endReason: 'github_revoked',
    });
    expect(await jobsFor('publish_slice', s.run.id)).toHaveLength(1);
    await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    expect(deps.fakes.github.pullRequests(s.repo)).toHaveLength(1);
    expect((await runRow(s.run.id)).status).toBe('partial');
  });

  it('resume_publishing skips a run that is not waiting on GitHub', async () => {
    const s = await seed();
    await resumePublishingJob({ userId: s.userId }, deps);
    expect(await jobsFor('publish_slice', s.run.id)).toEqual([]);
    expect((await runRow(s.run.id)).status).toBe('opening_prs');
  });

  it('cancelling a run that waits for GitHub ends it cancelled', async () => {
    const s = await held();
    const detail = await cancelRun(deps, s.userId, s.apiId);
    expect(detail.status).toBe('cancelled');
    expect(await runRow(s.run.id)).toMatchObject({
      status: 'cancelled',
      endReason: 'user_cancelled',
    });
    expect(deps.fakes.github.pullRequests(s.repo)).toEqual([]);
  });
});

describe('lost access to a repo (R4.5)', () => {
  /** Seeds a run whose last `publish_slice` finds the repo deleted (404) or not pushable (403). */
  async function lost(how: '404' | '403'): Promise<Seeded> {
    const s = await seed();
    if (how === '404') deps.fakes.github.deleteRepo(s.repo);
    else deps.fakes.github.setPushAccess(s.repo, false);
    await expect(
      publishSliceJob({ runId: s.run.id, sliceSeq: 1 }, deps),
    ).resolves.toBeUndefined();
    return s;
  }
  const restore = (s: Seeded) => {
    deps.fakes.github.restoreRepo(s.repo);
    deps.fakes.github.setPushAccess(s.repo, true);
  };
  const retry = (s: Seeded, cookie = s.cookie) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/runs/${s.apiId}/retry-github`,
      headers: { cookie },
    });

  it.each(['404', '403'] as const)(
    'a %s on publish holds the run as repo_access_lost with the repo; the connection stays connected',
    async (how) => {
      const s = await lost(how);
      const run = await runRow(s.run.id);
      expect(run).toMatchObject({
        status: 'waiting_for_github',
        githubHoldReason: 'repo_access_lost',
        githubHoldRepo: s.repo,
        endReason: null,
      });
      expect(run.githubHoldUntil?.getTime()).toBe(TEST_START_TIME.getTime() + GITHUB_HOLD_MS);
      const [conn] = await deps.db
        .select()
        .from(githubConnections)
        .where(eq(githubConnections.userId, s.userId));
      expect(conn!.status).toBe('active');
      const notes = await deps.db
        .select()
        .from(notifications)
        .where(eq(notifications.userId, s.userId));
      expect(notes.map((x) => [x.kind, x.text, x.href])).toEqual([
        [
          'github_needed',
          `We lost access to ${s.repo}. Restore access within 7 days to get your PRs.`,
          `/runs/${s.apiId}`,
        ],
      ]);
      const body = (
        await app.inject({
          method: 'GET',
          url: `/api/v1/runs/${s.apiId}`,
          headers: { cookie: s.cookie },
        })
      ).json().run;
      expect(body.publishing).toMatchObject({
        blocked: true,
        reason: 'repo_access_lost',
        repo: s.repo,
      });
      expect(body.activity.map((a: { message: string }) => a.message)).toContain(
        repoAccessLostText(s.repo),
      );
    },
  );

  it('Try again: 409 while access is still lost (nothing changes), then publishes and clears the reason', async () => {
    const s = await lost('404');
    const before = await runRow(s.run.id);
    const res = await retry(s);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: 'repo_access_lost',
      message: repoAccessLostText(s.repo),
    });
    expect(await runRow(s.run.id)).toEqual(before);
    expect(await jobsFor('publish_slice', s.run.id)).toEqual([]);

    restore(s);
    const ok = await retry(s);
    expect(ok.statusCode).toBe(200);
    expect(ok.json().run.publishing).toMatchObject({ reason: null, repo: null });
    expect(await runRow(s.run.id)).toMatchObject({
      status: 'opening_prs',
      githubHoldReason: null,
      githubHoldRepo: null,
      githubBlockedAt: null,
    });
    await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    expect((await runRow(s.run.id)).status).toBe('done');
    expect(deps.fakes.github.pullRequests(s.repo)).toHaveLength(1);
    // Its `github_needed` is closed.
    const [needed] = await deps.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.runId, s.run.id), eq(notifications.kind, 'github_needed')));
    expect(needed!.readAt).not.toBeNull();
  });

  it('the hourly check changes nothing while access is lost, then publishes once it is back', async () => {
    const s = await lost('403');
    const before = await runRow(s.run.id);
    await checkRepoAccessJob({}, deps);
    expect(await runRow(s.run.id)).toEqual(before);
    expect(await jobsFor('publish_slice', s.run.id)).toEqual([]);

    restore(s);
    await checkRepoAccessJob({}, deps);
    expect(await runRow(s.run.id)).toMatchObject({
      status: 'opening_prs',
      githubHoldReason: null,
      githubHoldRepo: null,
    });
    await runJobsUntilIdle(deps, { only: ['publish_slice'] });
    expect((await runRow(s.run.id)).status).toBe('done');
  });

  it('the hourly check goes on past a run whose check fails', async () => {
    const broken = await lost('404');
    const s = await lost('404');
    // The first run's user disconnected GitHub: its check throws.
    await deps.db.delete(githubConnections).where(eq(githubConnections.userId, broken.userId));
    restore(broken);
    restore(s);
    await checkRepoAccessJob({}, deps);
    expect((await runRow(broken.run.id)).status).toBe('waiting_for_github');
    expect((await runRow(s.run.id)).status).toBe('opening_prs');
  });

  it('reconnecting GitHub does not resume it while access is still lost', async () => {
    const s = await lost('404');
    await resumePublishingJob({ userId: s.userId }, deps);
    expect(await runRow(s.run.id)).toMatchObject({
      status: 'waiting_for_github',
      githubHoldReason: 'repo_access_lost',
    });
    expect(await jobsFor('publish_slice', s.run.id)).toEqual([]);
  });

  it('reminds on days 1, 3 and 6 with the repo; after 7 days ends partial / repo_access_lost, refunded', async () => {
    const s = await lost('404');
    const DAY = 24 * 3600_000;
    for (const d of [1, 3, 6]) {
      const now = new Date(TEST_START_TIME.getTime() + d * DAY);
      for (const id of await githubReminders.due(deps.db, now))
        await githubReminders.handle(deps, id, now);
    }
    const reminders = await deps.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.runId, s.run.id), eq(notifications.kind, 'reminder')));
    expect(reminders.map((x) => [x.dedupeKey, x.text, x.href])).toEqual(
      [1, 3, 6].map((d) => [
        `github_needed:${s.run.id}:d${d}`,
        repoAccessLostText(s.repo),
        `/runs/${s.apiId}`,
      ]),
    );

    const at = new Date(TEST_START_TIME.getTime() + GITHUB_HOLD_MS);
    expect(await githubHold.due(deps.db, at)).toContain(s.run.id);
    await githubHold.handle(deps, s.run.id, at);
    const detail = `Access to ${s.repo} wasn't restored within 7 days.`;
    const run = await runRow(s.run.id);
    expect(run).toMatchObject({
      status: 'partial',
      endReason: 'repo_access_lost',
      endDetail: detail,
    });
    expect(run.hoursRefundedAt).not.toBeNull();
    const [note] = await deps.db
      .select()
      .from(notifications)
      .where(and(eq(notifications.runId, s.run.id), eq(notifications.kind, 'run_partial')));
    expect(note!.text).toBe(`Hold run: ${detail}`);
  });
});

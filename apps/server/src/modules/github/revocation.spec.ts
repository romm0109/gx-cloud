import {
  githubConnections,
  notifications,
  repos,
  runRepos,
  runs,
  sliceRepos,
  slices,
  users,
  withTx,
} from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { publishSliceJob } from '../prs/slice-publish.js';
import { headBranchFor } from '../runs/service.js';
import { PLAN_LIMITS } from '../usage/limits.js';
import {
  checkGitHubAccess,
  GITHUB_REVOKED_NOTIFICATION,
  handleGitHubRevoked,
  withGitHub,
} from './revocation.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 0;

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

/** A user with a GitHub connection and `count` connected repos (push access). */
async function seedUser(count = 1) {
  const id = 72_000 + ++n;
  const gh = { id, login: `octo-rev-${id}`, token: `gho_rev_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const [user] = await deps.db
    .insert(users)
    .values({ email: `rev-${id}@test.dev`, passwordHash: 'x' })
    .returning();
  const enc = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId: user!.id,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext: enc.ciphertext,
    encryptionKeyVersion: enc.keyVersion,
    scopes: ['repo', 'read:org'],
  });
  const repoRows = [];
  for (let i = 0; i < count; i++) {
    const r = await deps.fakes.github.addRepo({
      owner: `acme-rev-${id}`,
      name: `r${i}`,
      access: { [gh.login]: 'push' },
    });
    const [row] = await deps.db
      .insert(repos)
      .values({
        userId: user!.id,
        githubRepoId: r.id,
        fullName: r.fullName,
        isPrivate: true,
      })
      .returning();
    repoRows.push(row!);
  }
  return { user: user!, gh, repos: repoRows };
}

async function seedRun(
  userId: string,
  status: (typeof runs.$inferInsert)['status'] = 'running',
) {
  const [run] = await deps.db
    .insert(runs)
    .values({
      userId,
      title: 'Revocation run',
      prdText: '# Revocation run\n',
      accessMode: 'subscription',
      autonomy: 'ask',
      taskApproval: false,
      strongModel: 'claude-opus-5-5',
      lightModel: 'claude-sonnet-5-5',
      limits: PLAN_LIMITS.free,
      status,
    })
    .returning();
  return run!;
}

const connection = async (userId: string) =>
  (
    await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, userId))
  )[0]!;
const runRow = async (runId: string) =>
  (await deps.db.select().from(runs).where(eq(runs.id, runId)))[0]!;
const revokedNotes = (userId: string) =>
  deps.db
    .select()
    .from(notifications)
    .where(
      and(
        eq(notifications.userId, userId),
        eq(notifications.kind, 'github_needed'),
      ),
    );

describe('check_github_access', () => {
  it('a revoked token: the connection is revoked and the user notified; the active run goes on', async () => {
    const s = await seedUser();
    const run = await seedRun(s.user.id);
    deps.fakes.github.revokeToken(s.gh.token);

    await checkGitHubAccess(deps);

    expect((await connection(s.user.id)).status).toBe('revoked');
    expect(await runRow(run.id)).toMatchObject({
      status: 'running',
      endReason: null,
      endedAt: null,
    });
    const notes = await revokedNotes(s.user.id);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toMatchObject({
      runId: null,
      dedupeKey: `github_revoked:${s.user.id}:2026-11-19`,
      href: '/settings#github',
      text: GITHUB_REVOKED_NOTIFICATION,
    });

    // Detected again the same day: still one notification. The next day: one more.
    await withTx(deps.db, (tx) => handleGitHubRevoked(tx, deps, s.user.id));
    expect(await revokedNotes(s.user.id)).toHaveLength(1);
    deps.clock.set(new Date('2026-11-20T12:00:00Z'));
    await withTx(deps.db, (tx) => handleGitHubRevoked(tx, deps, s.user.id));
    expect(await revokedNotes(s.user.id)).toHaveLength(2);
    expect((await runRow(run.id)).status).toBe('running');
  });

  it('a revoked token without an active run notifies too', async () => {
    const s = await seedUser();
    await seedRun(s.user.id, 'done');
    deps.fakes.github.revokeToken(s.gh.token);
    await checkGitHubAccess(deps);
    expect((await connection(s.user.id)).status).toBe('revoked');
    expect(await revokedNotes(s.user.id)).toHaveLength(1);
  });

  it('refreshes each repo: deleted → not_found, lost push → no_access, else active', async () => {
    const s = await seedUser(3);
    const [gone, pullOnly, fine] = s.repos;
    await deps.db
      .update(repos)
      .set({ status: 'no_access' })
      .where(eq(repos.id, fine!.id));
    deps.fakes.github.deleteRepo(gone!.fullName);
    deps.fakes.github.setAccess(pullOnly!.fullName, s.gh.login, 'pull');
    deps.clock.set(new Date('2026-11-20T03:17:00Z'));

    await checkGitHubAccess(deps);

    const rows = new Map(
      (
        await deps.db.select().from(repos).where(eq(repos.userId, s.user.id))
      ).map((r) => [r.id, r]),
    );
    expect(rows.get(gone!.id)!.status).toBe('not_found');
    expect(rows.get(pullOnly!.id)!.status).toBe('no_access');
    expect(rows.get(fine!.id)!.status).toBe('active');
    for (const r of rows.values())
      expect(r.lastCheckedAt.toISOString()).toBe('2026-11-20T03:17:00.000Z');
    const conn = await connection(s.user.id);
    expect(conn.status).toBe('active');
    expect(conn.lastCheckedAt.toISOString()).toBe('2026-11-20T03:17:00.000Z');
  });

  it('refreshes github_login when it changed', async () => {
    const s = await seedUser(0);
    await deps.db
      .update(githubConnections)
      .set({ githubLogin: 'old-name' })
      .where(eq(githubConnections.userId, s.user.id));
    await checkGitHubAccess(deps);
    expect((await connection(s.user.id)).githubLogin).toBe(s.gh.login);
  });
});

describe('a GitHub 401 elsewhere', () => {
  it('withGitHub: revokes, leaves the active run running and throws github_revoked', async () => {
    const s = await seedUser();
    const run = await seedRun(s.user.id);
    deps.fakes.github.revokeToken(s.gh.token);
    await expect(
      withGitHub(deps, s.user.id, (t) => deps.github.listRepos(t)),
    ).rejects.toMatchObject({
      code: 'github_revoked',
    });
    expect((await connection(s.user.id)).status).toBe('revoked');
    expect(await runRow(run.id)).toMatchObject({
      status: 'running',
      endReason: null,
    });
    expect(await revokedNotes(s.user.id)).toHaveLength(1);
  });

  it('publish_slice hitting a 401: the same revocation, the run waits for GitHub, and the job ends without a retry', async () => {
    const s = await seedUser();
    const run = await seedRun(s.user.id, 'opening_prs');
    const repo = s.repos[0]!;
    const [rr] = await deps.db
      .insert(runRepos)
      .values({
        runId: run.id,
        repoId: repo.id,
        githubRepoId: repo.githubRepoId,
        fullName: repo.fullName,
        position: 0,
        baseBranch: 'main',
        baseSha: (await deps.fakes.github.branchSha(repo.fullName, 'main'))!,
        headBranch: headBranchFor(run.id),
      })
      .returning();
    const [slice] = await deps.db
      .insert(slices)
      // Its demo is in (R13): nothing to show.
      .values({
        runId: run.id,
        seq: 1,
        title: 'All',
        summary: 'All of it.',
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
      .returning();
    await deps.db.insert(sliceRepos).values({
      sliceId: slice!.id,
      runRepoId: rr!.id,
      headBranch: headBranchFor(run.id),
      baseRef: 'main',
      bundleKey: `runs/${run.id}/bundles/${rr!.id}-s1.bundle`,
      publishState: 'pending',
    });
    deps.fakes.github.revokeToken(s.gh.token);

    // Resolves: graphile-worker doesn't retry a job that didn't throw.
    await expect(
      publishSliceJob({ runId: run.id, sliceSeq: 1 }, deps),
    ).resolves.toBeUndefined();

    expect((await connection(s.user.id)).status).toBe('revoked');
    expect(await runRow(run.id)).toMatchObject({
      status: 'waiting_for_github',
      endReason: null,
    });
    // One `github_needed`, the run's own (not the daily one of the revocation).
    expect(
      (await revokedNotes(s.user.id)).map((x) => [
        x.dedupeKey,
        x.text,
        x.href,
        x.runId,
      ]),
    ).toEqual([
      [
        `github_needed:${run.id}`,
        'Reconnect GitHub to get your pull requests',
        '/settings#github',
        run.id,
      ],
    ]);
  });

  it('a run start with a revoked token fails with github_revoked', async () => {
    const id = 73_000 + ++n;
    const gh = {
      id,
      login: `octo-start-${id}`,
      token: `gho_start_${id}_abcdefghij`,
    };
    deps.fakes.github.addUser(gh);
    const r = await deps.fakes.github.addRepo({
      owner: `acme-start-${id}`,
      name: 'api',
      access: { [gh.login]: 'push' },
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
    await deps.db.insert(repos).values({
      userId,
      githubRepoId: r.id,
      fullName: r.fullName,
      isPrivate: true,
    });
    deps.fakes.github.revokeToken(gh.token);

    const res = await mcpCall(app, key, 'start_run', {
      prd: '# x\n',
      repos: [{ fullName: r.fullName }],
      accessMode: 'subscription',
    });
    expect(res.error?.code).toBe('github_revoked');
    expect((await connection(userId)).status).toBe('revoked');
    const again = await mcpCall(app, key, 'start_run', {
      prd: '# x\n',
      repos: [{ fullName: r.fullName }],
      accessMode: 'subscription',
    });
    expect(again.error?.code).toBe('github_revoked');
  });
});

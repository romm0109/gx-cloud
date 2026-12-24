import {
  agentCredentials,
  githubConnections,
  notifications,
  repoReviewers,
  questions,
  repos,
  runEvents,
  runRepos,
  runs,
  sandboxes,
  sandboxRequests,
  tasks,
  usageLedger,
  users,
  withTx,
} from '@graph-execution-cloud/db';
import { CONTACT_EMAIL, fromApiId } from '@graph-execution-cloud/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  mcpCallExact,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun, seedSandbox } from '../../../test/runs.js';
import { isHoursRefunded, refundOf, seedHours } from '../../../test/usage.js';
import { buildApp } from '../../app.js';
import { putSecret } from '../repos/service.js';
import { grantSandboxes } from '../sandboxes/admission.js';
import { sandboxSpec } from '../sandboxes/jobs.js';
import { watchdog } from '../deadlines/watchdog.js';
import { addGrant } from '../usage/balance.js';
import { limitsFor } from '../usage/limits.js';
import { checkStartInTx, endRun, getRunSummary } from './service.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 14_000;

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

const HOUR = 3600_000;

/** A PRD with every required section, so it passes the PRD precheck. */
const PRD = [
  '# Add audit log',
  '',
  'Record every change.',
  '',
  '## Problem',
  'Nobody can tell who changed what.',
  '## Goals',
  '1. Every change is recorded.',
  '## Non-goals',
  'No export.',
  '## User stories',
  'As an admin, I want an audit log, so that I can see who changed what.',
  '## Requirements',
  '`GET /audit` lists changes.',
  '## Success criteria',
  '`GET /audit` returns 200 with the change.',
  '## Test plan',
  '1. Change a record, open /audit, see the change.',
  '',
].join('\n');

/**
 * A verified gx user with an API key, connected to a fresh GitHub user who can push to
 * `<owner>/api` (branch `main`) and read `<owner>/web`. Both repos are connected to gx Cloud.
 */
async function setup(
  opts: {
    verified?: boolean;
    github?: boolean;
    anthropicKey?: boolean;
    grantHours?: number;
  } = {},
) {
  const id = ++n;
  const gh = { id, login: `octo-${id}`, token: `gho_runs_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const owner = `acme-${id}`;
  const api = await deps.fakes.github.addRepo({
    owner,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const web = await deps.fakes.github.addRepo({
    owner,
    name: 'web',
    access: { [gh.login]: 'pull' },
  });
  const { cookie, userId, email } = await signUpAndLogIn(app, deps, {
    verified: opts.verified,
    grantHours: opts.grantHours,
  });
  const { key } = await createApiKey(app, cookie);
  if (opts.github !== false) {
    const { ciphertext, keyVersion } = deps.crypto.encrypt(gh.token);
    await deps.db.insert(githubConnections).values({
      userId,
      githubUserId: gh.id,
      githubLogin: gh.login,
      ciphertext,
      encryptionKeyVersion: keyVersion,
      scopes: ['repo', 'read:org'],
    });
  }
  for (const r of [api, web]) {
    await deps.db.insert(repos).values({
      userId,
      githubRepoId: r.id,
      fullName: r.fullName,
      isPrivate: true,
    });
  }
  if (opts.anthropicKey) {
    const { ciphertext, keyVersion } = deps.crypto.encrypt(
      JSON.stringify({ api_key: 'sk-ant-test' }),
    );
    await deps.db.insert(agentCredentials).values({
      userId,
      provider: 'anthropic',
      ciphertext,
      encryptionKeyVersion: keyVersion,
      hint: 'test',
    });
  }
  return {
    cookie,
    userId,
    email,
    key,
    owner,
    gh,
    repo: `${owner}/api`,
    readOnlyRepo: `${owner}/web`,
  };
}

type U = Awaited<ReturnType<typeof setup>>;

const start = (u: U, args: Record<string, unknown> = {}) =>
  mcpCallExact(app, u.key, 'start_run', {
    prd: PRD,
    repos: [{ fullName: u.repo }],
    accessMode: 'subscription',
    ...args,
  });

async function counts(userId: string) {
  const runRows = await deps.db
    .select()
    .from(runs)
    .where(eq(runs.userId, userId));
  const ledger = await deps.db
    .select()
    .from(usageLedger)
    .where(eq(usageLedger.userId, userId));
  return { runs: runRows.length, ledger: ledger.length };
}

async function jobsFor(runId: string, name: string) {
  const { rows } = await deps.pool.query(
    `select j.key, j.payload from graphile_worker._private_jobs j
     join graphile_worker._private_tasks t on t.id = j.task_id
     where t.identifier = $1 and j.payload->>'runId' = $2`,
    [name, runId],
  );
  return rows;
}

async function startOk(u: U, args: Record<string, unknown> = {}) {
  const res = await start(u, args);
  expect(res.error).toBeUndefined();
  return res.result.structuredContent.run as {
    id: string;
    status: string;
    url: string;
    message: string;
  };
}

const end = async (
  runId: string,
  status: 'done' | 'cancelled' | 'failed',
  endReason: Parameters<typeof endRun>[3]['endReason'] = null,
) => {
  // `done` is only reachable from `opening_prs` (RUN_TRANSITIONS).
  if (status === 'done')
    await deps.db
      .update(runs)
      .set({ status: 'opening_prs' })
      .where(eq(runs.id, runId));
  return withTx(deps.db, (tx) =>
    endRun(tx, deps, runId, { status, endReason, endDetail: null }),
  );
};

describe('start_run', () => {
  it('starts a run in one transaction and answers with the link', async () => {
    const u = await setup();
    const run = await startOk(u);
    expect(run.id).toMatch(/^run_[0-9a-f]{32}$/);
    expect(run.status).toBe('starting');
    expect(run.url).toBe(`http://app.test/runs/${run.id}`);
    expect(run.message).toBe(
      `Run started with Claude. A Claude sign-in link will be ready within a minute: call get_run_status with runId "${run.id}" to get it.`,
    );
    expect(run).toMatchObject({
      title: 'Add audit log',
      phase: 'Starting',
      needsInput: false,
      paused: false,
    });

    const runId = fromApiId('run', run.id);
    const [row] = await deps.db.select().from(runs).where(eq(runs.id, runId));
    expect(row).toMatchObject({
      status: 'starting',
      accessMode: 'subscription',
      prdText: PRD,
      provider: 'claude',
    });
    expect(row!.limits).toMatchObject({ activeRuns: 3, reposPerRun: 7 });

    const rr = await deps.db
      .select()
      .from(runRepos)
      .where(eq(runRepos.runId, runId));
    expect(rr).toHaveLength(1);
    expect(rr[0]).toMatchObject({
      fullName: u.repo,
      position: 0,
      baseBranch: 'main',
      baseSha: await deps.fakes.github.branchSha(u.repo, 'main'),
      headBranch: `gx/${run.id}`,
    });

    // A start writes no usage_ledger row: the day's hours count the run's working time.
    expect(
      await deps.db
        .select()
        .from(usageLedger)
        .where(eq(usageLedger.runId, runId)),
    ).toEqual([]);
    const events = await deps.db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, runId));
    expect(events.map((e) => e.type)).toEqual(['run.created']);
    const jobs = await jobsFor(runId, 'create_sandbox');
    expect(jobs).toHaveLength(1);
    expect(jobs[0].key).toBe(`create_sandbox:${runId}:1`);
  });

  it('answers an api_key run with the follow link', async () => {
    const u = await setup({ anthropicKey: true });
    const res = await mcpCall(app, u.key, 'start_run', {
      prd: PRD,
      repos: [{ fullName: u.repo }],
    });
    const run = res.result.structuredContent.run;
    expect(run.message).toBe(
      `Run started with Claude. Follow it at ${run.url}.`,
    );
    const [row] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, fromApiId('run', run.id)));
    expect(row!.accessMode).toBe('api_key');
  });

  it('returns the same run for the same idempotency key', async () => {
    const u = await setup();
    const a = await startOk(u, { idempotencyKey: 'k1' });
    const b = await startOk(u, { idempotencyKey: 'k1' });
    expect(b.id).toBe(a.id);
    expect(await counts(u.userId)).toEqual({ runs: 1, ledger: 0 });
  });

  it('defaults autonomy and task approval to the settings, and the input overrides them', async () => {
    const u = await setup();
    await deps.db
      .update(users)
      .set({ defaultAutonomy: 'decide', defaultTaskApproval: true })
      .where(eq(users.id, u.userId));
    const a = await startOk(u);
    const [rowA] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, fromApiId('run', a.id)));
    expect(rowA).toMatchObject({ autonomy: 'decide', taskApproval: true });
    await end(rowA!.id, 'cancelled', 'user_cancelled');

    const b = await startOk(u, { autonomy: 'ask', taskApproval: false });
    const [rowB] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, fromApiId('run', b.id)));
    expect(rowB).toMatchObject({ autonomy: 'ask', taskApproval: false });
  });

  it("snapshots slicePrs and prSize from the settings or the input, and keeps them when the settings change", async () => {
    const u = await setup();
    const runRow = async (apiId: string) => {
      const [row] = await deps.db
        .select()
        .from(runs)
        .where(eq(runs.id, fromApiId('run', apiId)));
      return row!;
    };
    const userRow = async () => {
      const [row] = await deps.db.select().from(users).where(eq(users.id, u.userId));
      return row!;
    };

    // A new user's settings: stacked PRs, bigger.
    const a = await startOk(u);
    expect(a).toMatchObject({ slicePrs: true, prSize: 'bigger' });
    expect(await runRow(a.id)).toMatchObject({ slicePrs: true, prSize: 'bigger' });
    await end(fromApiId('run', a.id), 'cancelled', 'user_cancelled');

    await deps.db.update(users).set({ slicePrs: false }).where(eq(users.id, u.userId));
    const b = await startOk(u);
    expect(await runRow(b.id)).toMatchObject({ slicePrs: false, prSize: 'bigger' });
    await end(fromApiId('run', b.id), 'cancelled', 'user_cancelled');

    // The input overrides the settings for this run only.
    await deps.db.update(users).set({ slicePrs: true }).where(eq(users.id, u.userId));
    const c = await startOk(u, { slicePrs: false, prSize: 'smaller' });
    expect(c).toMatchObject({ slicePrs: false, prSize: 'smaller' });
    expect(await runRow(c.id)).toMatchObject({ slicePrs: false, prSize: 'smaller' });
    expect(await userRow()).toMatchObject({ slicePrs: true, prSize: 'bigger' });

    // A later settings change leaves the runs as they started.
    await deps.db
      .update(users)
      .set({ slicePrs: true, prSize: 'smaller' })
      .where(eq(users.id, u.userId));
    expect(await runRow(b.id)).toMatchObject({ slicePrs: false, prSize: 'bigger' });
    expect(await runRow(c.id)).toMatchObject({ slicePrs: false, prSize: 'smaller' });

    const detail = await app.inject({
      method: 'GET',
      url: `/api/v1/runs/${c.id}`,
      headers: { cookie: u.cookie },
    });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().run).toMatchObject({ slicePrs: false, prSize: 'smaller' });
  });

  it('stores the provider and the models at creation; a later settings change keeps them', async () => {
    const u = await setup();
    const patchSettings = async (payload: Record<string, unknown>) => {
      const res = await app.inject({
        method: 'PATCH',
        url: '/api/v1/settings',
        headers: { cookie: u.cookie },
        payload,
      });
      expect(res.statusCode, res.body).toBe(200);
    };
    const hello = async (runId: string) => {
      const { token } = await seedSandbox(deps, runId);
      const res = await app.inject({
        method: 'POST',
        url: '/runner/v1/hello',
        headers: { authorization: `Bearer ${token}` },
        payload: { generation: 1 },
      });
      expect(res.statusCode).toBe(200);
      return res.json();
    };
    await patchSettings({
      models: {
        claude: { strong: 'claude-fable-5-2', light: 'claude-haiku-5-5' },
      },
    });
    const a = await startOk(u);
    const runId = fromApiId('run', a.id);
    expect((a as unknown as { provider: string }).provider).toBe('claude');
    await patchSettings({
      models: {
        claude: { strong: 'claude-sonnet-5-5', light: 'claude-sonnet-5-5' },
      },
    });
    const [row] = await deps.db.select().from(runs).where(eq(runs.id, runId));
    expect(row).toMatchObject({
      provider: 'claude',
      strongModel: 'claude-fable-5-2',
      lightModel: 'claude-haiku-5-5',
    });
    const config = await hello(runId);
    expect(config).toMatchObject({
      provider: 'claude',
      strongModel: 'claude-fable-5-2',
      lightModel: 'claude-haiku-5-5',
    });
    expect(config.gateway.openaiBaseUrl).toBeNull();

    const list = await app.inject({
      method: 'GET',
      url: '/api/v1/runs',
      headers: { cookie: u.cookie },
    });
    expect(list.json().runs[0]).toMatchObject({ id: a.id, provider: 'claude' });
  });

  it('takes this run\'s models from start_run; a left-out one comes from the settings', async () => {
    const u = await setup();
    const a = await startOk(u, { models: { strong: 'claude-haiku-5-5' } });
    const [row] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, fromApiId('run', a.id)));
    expect(row).toMatchObject({
      strongModel: 'claude-haiku-5-5',
      lightModel: 'claude-sonnet-5-5',
    });
    const b = await startOk(u, {
      models: { strong: 'claude-sonnet-5-5', light: 'claude-haiku-5-5' },
      idempotencyKey: 'models-b',
    });
    const [rowB] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, fromApiId('run', b.id)));
    expect(rowB).toMatchObject({
      strongModel: 'claude-sonnet-5-5',
      lightModel: 'claude-haiku-5-5',
    });
  });

  it('treats a saved codex default as claude while Codex is off, and keeps the saved value', async () => {
    const u = await setup();
    await deps.db
      .update(users)
      .set({ defaultProvider: 'codex' })
      .where(eq(users.id, u.userId));
    const run = await startOk(u);
    const [row] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, fromApiId('run', run.id)));
    expect(row!.provider).toBe('claude');
    const [user] = await deps.db
      .select()
      .from(users)
      .where(eq(users.id, u.userId));
    expect(user!.defaultProvider).toBe('codex');
  });

  it('uses the repo default base branch, then the input branch', async () => {
    const u = await setup();
    await deps.fakes.github.commit(
      u.repo,
      'develop',
      { 'd.txt': 'd' },
      'develop',
    );
    await deps.db
      .update(repos)
      .set({ defaultBaseBranch: 'develop' })
      .where(eq(repos.fullName, u.repo));
    const run = await startOk(u, {
      repos: [{ fullName: u.repo.toUpperCase() }],
    });
    const [rr] = await deps.db
      .select()
      .from(runRepos)
      .where(eq(runRepos.runId, fromApiId('run', run.id)));
    expect(rr).toMatchObject({ baseBranch: 'develop', fullName: u.repo });
  });
});

describe('start_run refusals', () => {
  async function expectRefused(
    u: U,
    args: Record<string, unknown>,
    code: string,
    message: string,
  ) {
    const res = await start(u, args);
    expect(res.result?.isError).toBe(true);
    expect(res.error).toMatchObject({ code, message });
    expect(await counts(u.userId)).toEqual({ runs: 0, ledger: 0 });
    return res;
  }

  it('provider_unavailable for provider codex', async () => {
    const u = await setup();
    await expectRefused(
      u,
      { provider: 'codex' },
      'provider_unavailable',
      "Codex isn't available yet.",
    );
  });

  it('model_unavailable for a model the provider doesn\'t list', async () => {
    const u = await setup();
    const res = await start(u, { models: { light: 'gpt-6.2-sol' } });
    expect(res.result?.isError).toBe(true);
    expect(res.error).toMatchObject({ code: 'model_unavailable' });
    expect(res.error?.message).toContain("gpt-6.2-sol isn't a Claude model gx can use");
    expect(await counts(u.userId)).toEqual({ runs: 0, ledger: 0 });
  });

  it('email_not_verified', async () => {
    const u = await setup({ verified: false });
    await expectRefused(
      u,
      {},
      'email_not_verified',
      `Verify your email before starting a run. We sent a link to ${u.email}.`,
    );
  });

  it('too_many_repos', async () => {
    const u = await setup();
    const many = Array.from({ length: 8 }, (_, i) => ({
      fullName: `${u.owner}/r${i}`,
    }));
    await expectRefused(
      u,
      { repos: many },
      'too_many_repos',
      'A run can use at most 7 repos. You gave 8.',
    );
  });

  it('refuses duplicate repos as invalid input', async () => {
    const u = await setup();
    const res = await start(u, {
      repos: [{ fullName: u.repo }, { fullName: u.repo.toUpperCase() }],
    });
    expect(res.error?.code).toBe('invalid_request');
  });

  it('github_not_connected', async () => {
    const u = await setup({ github: false });
    await expectRefused(
      u,
      {},
      'github_not_connected',
      'Connect GitHub first at http://app.test/settings.',
    );
  });

  it('github_revoked (stored)', async () => {
    const u = await setup();
    await deps.db
      .update(githubConnections)
      .set({ status: 'revoked' })
      .where(eq(githubConnections.userId, u.userId));
    await expectRefused(
      u,
      {},
      'github_revoked',
      "gx Cloud's GitHub access was revoked. Reconnect at http://app.test/settings.",
    );
  });

  it('github_revoked (GitHub answers 401) marks the connection revoked', async () => {
    const u = await setup();
    deps.fakes.github.revokeToken(u.gh.token);
    await expectRefused(
      u,
      {},
      'github_revoked',
      "gx Cloud's GitHub access was revoked. Reconnect at http://app.test/settings.",
    );
    const [conn] = await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, u.userId));
    expect(conn!.status).toBe('revoked');
  });

  it('repo_not_connected', async () => {
    const u = await setup();
    const res = await expectRefused(
      u,
      { repos: [{ fullName: `${u.owner}/other` }] },
      'repo_not_connected',
      `${u.owner}/other isn't connected to gx Cloud. Connect it at http://app.test/settings.`,
    );
    expect(res.error?.details).toEqual({ repo: `${u.owner}/other` });
  });

  it('selects a repo that is not selected yet when running locally (NODE_ENV=development)', async () => {
    const u = await setup();
    const extra = await deps.fakes.github.addRepo({
      owner: u.owner,
      name: 'extra',
      access: { [u.gh.login]: 'push' },
    });
    const before = deps.config.NODE_ENV;
    deps.config.NODE_ENV = 'development';
    try {
      // A repo GitHub can't see is still refused.
      await expectRefused(
        u,
        { repos: [{ fullName: `${u.owner}/missing` }] },
        'repo_not_connected',
        `${u.owner}/missing isn't connected to gx Cloud. Connect it at http://app.test/settings.`,
      );
      const run = await startOk(u, { repos: [{ fullName: extra.fullName }] });
      const [linked] = await deps.db
        .select({ repoId: runRepos.repoId })
        .from(runRepos)
        .where(eq(runRepos.runId, fromApiId('run', run.id)));
      const rows = await deps.db
        .select()
        .from(repos)
        .where(and(eq(repos.userId, u.userId), eq(repos.githubRepoId, extra.id)));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.status).toBe('active');
      expect(linked!.repoId).toBe(rows[0]!.id);
    } finally {
      deps.config.NODE_ENV = before;
    }
  });

  it('repo_not_found marks the repo not_found', async () => {
    const u = await setup();
    await deps.db.insert(repos).values({
      userId: u.userId,
      githubRepoId: 999_999,
      fullName: `${u.owner}/gone`,
      isPrivate: true,
    });
    await expectRefused(
      u,
      { repos: [{ fullName: `${u.owner}/gone` }] },
      'repo_not_found',
      `${u.owner}/gone doesn't exist on GitHub, or your GitHub account can't see it.`,
    );
    const [row] = await deps.db
      .select()
      .from(repos)
      .where(eq(repos.fullName, `${u.owner}/gone`));
    expect(row!.status).toBe('not_found');
  });

  it('no_write_access marks the repo no_access', async () => {
    const u = await setup();
    await expectRefused(
      u,
      { repos: [{ fullName: u.readOnlyRepo }] },
      'no_write_access',
      `You don't have write access to ${u.readOnlyRepo} on GitHub, so gx Cloud can't open a pull request there.`,
    );
    const [row] = await deps.db
      .select()
      .from(repos)
      .where(eq(repos.fullName, u.readOnlyRepo));
    expect(row!.status).toBe('no_access');
  });

  it('base_branch_not_found', async () => {
    const u = await setup();
    await expectRefused(
      u,
      { repos: [{ fullName: u.repo, baseBranch: 'nope' }] },
      'base_branch_not_found',
      `Branch nope doesn't exist in ${u.repo}.`,
    );
  });

  it('claude_access_missing', async () => {
    const u = await setup();
    await expectRefused(
      u,
      { accessMode: 'api_key' },
      'claude_access_missing',
      'Add your Anthropic API key at http://app.test/settings, or start the run with accessMode "subscription".',
    );
  });

  /** Records `ms` of working time today for `u`, on an ended run of theirs. */
  async function usedHours(u: U, ms: number) {
    const { run } = await seedRun(deps, { status: 'done' });
    await deps.db
      .update(runs)
      .set({ userId: u.userId })
      .where(eq(runs.id, run.id));
    await seedHours(deps, { userId: u.userId, id: run.id }, ms);
  }
  const limitNotes = (u: U) =>
    deps.db
      .select()
      .from(notifications)
      .where(
        and(
          eq(notifications.userId, u.userId),
          eq(notifications.kind, 'no_balance'),
        ),
      );
  /** Gives `u` a grant of `ms` (a user set up with `grantHours: 0` has none). */
  const grant = (u: U, ms: number, kind: 'trial' | 'admin' = 'admin') =>
    withTx(deps.db, (tx) => addGrant(tx, u.userId, { kind, ms }, deps.clock.now()));
  /** `checkStartInTx` for `u` as it is in the database, rolled back. */
  const checkDirect = (u: U, opts: { acceptLowHours?: boolean } = {}) =>
    withTx(deps.db, async (tx) => {
      const [user] = await tx.select().from(users).where(eq(users.id, u.userId));
      await checkStartInTx(tx, user!, limitsFor(user!.plan), deps.clock.now(), opts);
    });

  it('no_hours with no grant: 429 with the Connect GitHub message, one no_balance notification', async () => {
    const u = await setup({ grantHours: 0 });
    const res = await start(u);
    expect(res.error).toMatchObject({
      code: 'no_hours',
      message: 'Connect GitHub to get your 10 free working hours.',
      details: { leftMs: 0, contactEmail: CONTACT_EMAIL, trial: 'none' },
    });
    await expect(checkDirect(u)).rejects.toMatchObject({
      status: 429,
      code: 'no_hours',
    });
    expect(await counts(u.userId)).toEqual({ runs: 0, ledger: 0 });
    expect(await limitNotes(u)).toEqual([
      expect.objectContaining({
        text: `You have no working hours left. Need more hours? Email ${CONTACT_EMAIL}.`,
        href: '/usage',
      }),
    ]);
    // A second refused start, with the same latest grant, sends no second notification.
    expect((await start(u)).error).toMatchObject({ code: 'no_hours' });
    expect(await limitNotes(u)).toHaveLength(1);
  });

  it('no_hours with the grants used up: 429 with the email message; a refund gives the hours back', async () => {
    const u = await setup({ grantHours: 0 });
    await grant(u, 8 * HOUR, 'trial');
    const a = await startOk(u);
    await seedHours(deps, { userId: u.userId, id: fromApiId('run', a.id) }, 8 * HOUR);

    const res = await start(u);
    expect(res.error).toMatchObject({
      code: 'no_hours',
      message: `You have no working hours left. Need more hours? Email ${CONTACT_EMAIL}.`,
      details: { leftMs: 0, contactEmail: CONTACT_EMAIL, trial: 'active' },
    });
    expect(await counts(u.userId)).toEqual({ runs: 1, ledger: 0 });
    expect(await limitNotes(u)).toHaveLength(1);

    // A run that failed on our side gives its hours back.
    expect(
      (await end(fromApiId('run', a.id), 'failed', 'internal_error')).refunded,
    ).toBe(true);
    await startOk(u);
  });

  it('the internal plan starts without any grant', async () => {
    const u = await setup({ grantHours: 0 });
    await deps.db.update(users).set({ plan: 'internal' }).where(eq(users.id, u.userId));
    await startOk(u);
  });

  it('low_hours with 30 min left: 409 with leftMs and the active runs, no resetsAt, no notification; acceptLowHours starts it', async () => {
    const u = await setup({ grantHours: 0 });
    await grant(u, 8 * HOUR);
    const a = await startOk(u);
    await usedHours(u, 8 * HOUR - 30 * 60_000);

    const res = await start(u);
    expect(res.error).toEqual({
      code: 'low_hours',
      message:
        'You have 30 min of working time left. If it runs out, the run saves its work and stops, and you can resume it when you have more hours. Ask the user, and if they want to go ahead call start_run again with acceptLowHours: true.',
      details: {
        leftMs: 30 * 60_000,
        activeRuns: [{ runId: a.id, title: 'Add audit log', counting: false }],
      },
    });
    await expect(checkDirect(u)).rejects.toMatchObject({
      status: 409,
      code: 'low_hours',
    });
    expect(await counts(u.userId)).toEqual({ runs: 2, ledger: 0 });
    expect(await limitNotes(u)).toEqual([]);

    const ok = await startOk(u, { acceptLowHours: true });
    expect(ok.status).toBe('starting');
    expect(await counts(u.userId)).toEqual({ runs: 3, ledger: 0 });
  });

  it('exactly 1 h left starts without acceptLowHours', async () => {
    const u = await setup({ grantHours: 0 });
    await grant(u, 8 * HOUR);
    await usedHours(u, 7 * HOUR);
    await startOk(u);
  });

  it('active_run_limit: a Free user can have 3 active runs; the 4th is refused', async () => {
    const u = await setup();
    const a = await startOk(u);
    const b = await startOk(u);
    const c = await startOk(u);
    const res = await start(u);
    expect(res.error).toMatchObject({
      code: 'active_run_limit',
      message:
        "You have 3 active runs, the Free plan's limit. Cancel one or wait for one to end before starting another.",
      details: { runId: a.id, runIds: [a.id, b.id, c.id], activeRuns: 3 },
    });
    expect(await counts(u.userId)).toEqual({ runs: 3, ledger: 0 });
  });

  it('a start writes no usage_ledger row', async () => {
    const u = await setup();
    await startOk(u);
    await startOk(u, { acceptLowHours: true });
    expect(await counts(u.userId)).toEqual({ runs: 2, ledger: 0 });
  });

  describe('plans', () => {
    const setPlan = (u: U, plan: string) =>
      deps.db.update(users).set({ plan }).where(eq(users.id, u.userId));
    const limitsOf = async (runId: string) =>
      (
        await deps.db
          .select()
          .from(runs)
          .where(eq(runs.id, fromApiId('run', runId)))
      )[0]!.limits as Record<string, number>;

    it('a retired Pro plan reads as Free: 3 active runs; the 4th fails with active_run_limit', async () => {
      const u = await setup();
      await setPlan(u, 'pro');
      const a = await startOk(u);
      const b = await startOk(u);
      const c = await startOk(u);
      expect(await limitsOf(a.id)).toMatchObject({ activeRuns: 3 });

      const res = await start(u);
      expect(res.error).toMatchObject({
        code: 'active_run_limit',
        message:
          "You have 3 active runs, the Free plan's limit. Cancel one or wait for one to end before starting another.",
        details: { runIds: [a.id, b.id, c.id], activeRuns: 3 },
      });
      expect(await counts(u.userId)).toEqual({ runs: 3, ledger: 0 });

      // Ending one frees a slot.
      await end(fromApiId('run', a.id), 'done');
      await startOk(u);
    });

    it('an unknown plan gets the Free limits', async () => {
      const u = await setup();
      await setPlan(u, 'enterprise');
      const a = await startOk(u);
      expect(await limitsOf(a.id)).toMatchObject({ activeRuns: 3 });
      await startOk(u);
      await startOk(u);
      expect((await start(u)).error).toMatchObject({
        code: 'active_run_limit',
      });
    });
  });

  it('parallel Free starts with one active slot left: exactly one succeeds', async () => {
    const u = await setup();
    await startOk(u);
    await startOk(u);
    const results = await Promise.all([start(u), start(u), start(u)]);
    const ok = results.filter((r) => !r.error);
    expect(ok).toHaveLength(1);
    for (const r of results.filter((x) => x.error))
      expect(r.error!.code).toBe('active_run_limit');
    expect(await counts(u.userId)).toEqual({ runs: 3, ledger: 0 });
  });

  it('requires a valid API key', async () => {
    const res = await mcpCall(app, 'gx_nope', 'start_run', {
      prd: PRD,
      repos: [{ fullName: 'a/b' }],
    });
    expect(res.status).toBe(401);
  });
});

describe('start_run PRD precheck', () => {
  /** The PRD with one `## ` section (and its body) taken out. */
  const without = (section: string) =>
    PRD.replace(new RegExp(`## ${section}\n[^\n]*\n`), '');

  it('refuses a PRD without ## Test plan: prd_incomplete, no run, no charge', async () => {
    const u = await setup();
    const res = await start(u, { prd: without('Test plan') });
    expect(res.result?.isError).toBe(true);
    expect(res.error).toEqual({
      code: 'prd_incomplete',
      message:
        'The PRD is missing required sections: Test plan. Write it with /gx-prd and start again.',
      details: {
        missing: [
          {
            section: 'Test plan',
            problem: 'missing',
            fix: 'Add a ## Test plan with end-to-end scenarios',
          },
        ],
      },
    });
    expect(await counts(u.userId)).toEqual({ runs: 0, ledger: 0 });
  });

  it('names every missing section in the message, in order', async () => {
    const u = await setup();
    const res = await start(u, {
      prd: without('Non-goals').replace(/## Test plan\n[^\n]*\n/, ''),
    });
    expect(res.error).toMatchObject({
      code: 'prd_incomplete',
      message:
        'The PRD is missing required sections: Non-goals, Test plan. Write it with /gx-prd and start again.',
    });
    expect(
      (res.error!.details!.missing as { section: string }[]).map(
        (m) => m.section,
      ),
    ).toEqual(['Non-goals', 'Test plan']);
    expect(await counts(u.userId)).toEqual({ runs: 0, ledger: 0 });
  });

  it('counts an empty section as missing', async () => {
    const u = await setup();
    const prd = PRD.replace(/## Test plan\n[^\n]*\n/, '## Test plan\n\n   \n');
    const res = await start(u, { prd });
    expect(res.error).toMatchObject({
      code: 'prd_incomplete',
      details: { missing: [{ section: 'Test plan', problem: 'empty' }] },
    });
    expect(await counts(u.userId)).toEqual({ runs: 0, ledger: 0 });
  });

  it('accepts alias headings', async () => {
    const u = await setup();
    const prd = PRD.replace('## Test plan', '## E2E tests')
      .replace('## Non-goals', '## Out of scope')
      .replace('## Success criteria', '## Acceptance criteria');
    const run = await startOk(u, { prd });
    expect(run.status).toBe('starting');
    expect(await counts(u.userId)).toEqual({ runs: 1, ledger: 0 });
  });

  it('keeps repo secrets out of the log', async () => {
    const u = await setup();
    const [repo] = await deps.db
      .select()
      .from(repos)
      .where(eq(repos.fullName, u.repo));
    const secret = 'sk_live_audit_secret_1234';
    await putSecret(deps.db, repo!.id, 'STRIPE_KEY', secret, deps.crypto);
    const lines: unknown[] = [];
    const info = vi.spyOn(deps.logger, 'info').mockImplementation(((
      ...args: unknown[]
    ) => {
      lines.push(args);
    }) as never);
    try {
      const res = await start(u, { prd: `# Use ${secret}\n\nNothing else.` });
      expect(res.error?.code).toBe('prd_incomplete');
    } finally {
      info.mockRestore();
    }
    const logged = JSON.stringify(lines);
    expect(logged).toContain('start refused');
    expect(logged).not.toContain(secret);
  });
});

describe('state helpers', () => {
  async function runWithTask(u: U, started: boolean) {
    const runId = fromApiId('run', (await startOk(u)).id);
    const [rr] = await deps.db
      .select()
      .from(runRepos)
      .where(eq(runRepos.runId, runId));
    await deps.db.insert(tasks).values({
      runId,
      seq: 1,
      engineTaskId: 't1',
      runRepoId: rr!.id,
      title: 'T1',
      spec: 's',
      provider: 'claude',
      startedAt: started ? deps.clock.now() : null,
    });
    return runId;
  }

  it('endRun refunds user_cancelled before any task started, once', async () => {
    const u = await setup();
    const runId = await runWithTask(u, false);
    const q = await deps.db
      .insert(questions)
      .values({
        runId,
        kind: 'clarify',
        prompt: 'p',
        reason: 'r',
        options: [{ id: 'a' }, { id: 'b' }],
        recommendationReason: 'x',
        expiresAt: new Date(TEST_START_TIME.getTime() + 3600_000),
      })
      .returning();
    // The run's first sandbox row was inserted by `start_run` (its request was granted).
    await deps.db
      .update(runs)
      .set({
        status: 'running',
        computeCountingSince: TEST_START_TIME,
        computeUsedMs: 1000,
      })
      .where(eq(runs.id, runId));
    deps.clock.advance(60_000);

    expect(await end(runId, 'cancelled', 'user_cancelled')).toEqual({
      changed: true,
      refunded: true,
    });
    expect(await end(runId, 'cancelled', 'user_cancelled')).toEqual({
      changed: false,
      refunded: false,
    });

    const [row] = await deps.db.select().from(runs).where(eq(runs.id, runId));
    expect(row).toMatchObject({
      status: 'cancelled',
      endReason: 'user_cancelled',
      computeUsedMs: 61_000,
      computeCountingSince: null,
      signInUrl: null,
    });
    expect(row!.endedAt).toEqual(deps.clock.now());
    const [qq] = await deps.db
      .select()
      .from(questions)
      .where(eq(questions.id, q[0]!.id));
    expect(qq!.status).toBe('withdrawn');
    expect(await refundOf(deps, runId)).toMatchObject({
      day: '2026-11-19',
      refundReason: 'user_cancelled',
    });
    expect((await getRunSummary(deps, runId))!.refunded).toBe(true);
    const jobs = await jobsFor(runId, 'destroy_sandbox');
    expect(jobs).toHaveLength(1);
    expect(jobs[0].key).toMatch(new RegExp(`^destroy_sandbox:${runId}:`));
  });

  it('endRun does not refund user_cancelled after a task merged', async () => {
    const u = await setup();
    const runId = await runWithTask(u, true);
    await deps.db
      .update(tasks)
      .set({ state: 'merged' })
      .where(eq(tasks.runId, runId));
    expect(await end(runId, 'cancelled', 'user_cancelled')).toEqual({
      changed: true,
      refunded: false,
    });
  });

  it('endRun refunds internal_error even after a task started', async () => {
    const u = await setup();
    const runId = await runWithTask(u, true);
    expect(await end(runId, 'failed', 'internal_error')).toEqual({
      changed: true,
      refunded: true,
    });
    expect(await isHoursRefunded(deps, runId)).toBe(true);
    expect((await getRunSummary(deps, runId))!.refunded).toBe(true);
  });
});

describe('start_run with FEATURE_CODEX on', () => {
  beforeAll(() => {
    deps.config.FEATURE_CODEX = true;
  });
  afterAll(() => {
    deps.config.FEATURE_CODEX = false;
  });

  const OPENAI_KEY = 'sk-valid-start-run-0123456789abcdef';
  async function saveOpenAIKey(userId: string) {
    const { ciphertext, keyVersion } = deps.crypto.encrypt(
      JSON.stringify({ api_key: OPENAI_KEY }),
    );
    await deps.db.insert(agentCredentials).values({
      userId,
      provider: 'openai',
      ciphertext,
      encryptionKeyVersion: keyVersion,
      hint: 'cdef',
    });
  }
  const rowOf = async (apiId: string) =>
    (
      await deps.db
        .select()
        .from(runs)
        .where(eq(runs.id, fromApiId('run', apiId)))
    )[0]!;

  it('uses the default provider when start_run names none', async () => {
    const u = await setup();
    await deps.db
      .update(users)
      .set({ defaultProvider: 'codex' })
      .where(eq(users.id, u.userId));
    const run = await startOk(u);
    expect(await rowOf(run.id)).toMatchObject({
      provider: 'codex',
      strongModel: 'gpt-6.2-sol',
      lightModel: 'gpt-6-luna',
    });
    expect((run as unknown as { provider: string }).provider).toBe('codex');
  });

  it('a Codex run with no OpenAI key and no accessMode uses the subscription', async () => {
    // An Anthropic key doesn't count for Codex.
    const u = await setup({ anthropicKey: true });
    const run = await startOk(u, { provider: 'codex', accessMode: undefined });
    expect(await rowOf(run.id)).toMatchObject({
      provider: 'codex',
      accessMode: 'subscription',
    });
    expect(run.message).toContain('Run started with Codex.');
  });

  it('a Codex run with a valid OpenAI key and no accessMode uses the key', async () => {
    const u = await setup();
    await saveOpenAIKey(u.userId);
    const run = await startOk(u, { provider: 'codex', accessMode: undefined });
    expect(await rowOf(run.id)).toMatchObject({
      provider: 'codex',
      accessMode: 'api_key',
    });
    expect(run.message).toBe(
      `Run started with Codex. Follow it at ${run.url}.`,
    );
  });

  it('gives only the main sandbox of a Claude subscription run the stored login (CLAUDE_CODE_OAUTH_TOKEN)', async () => {
    const u = await setup();
    const a = await startOk(u, { idempotencyKey: 'stored-login' });
    const [row] = await deps.db
      .select()
      .from(runs)
      .where(eq(runs.id, fromApiId('run', a.id)));
    expect(sandboxSpec(deps.config, row!, 1, 'tok').env.GX_CLAUDE_OAUTH_TOKEN).toBeUndefined();
    deps.config.CLAUDE_CODE_OAUTH_TOKEN = 'sk-ant-oat01-stored';
    try {
      expect(sandboxSpec(deps.config, row!, 1, 'tok').env.GX_CLAUDE_OAUTH_TOKEN).toBe(
        'sk-ant-oat01-stored',
      );
      expect(
        sandboxSpec(deps.config, row!, 1, 'tok', [], { job: 'slice', sliceId: 's1' }).env
          .GX_CLAUDE_OAUTH_TOKEN,
      ).toBeUndefined();
      expect(
        sandboxSpec(deps.config, { ...row!, accessMode: 'api_key' }, 1, 'tok').env
          .GX_CLAUDE_OAUTH_TOKEN,
      ).toBeUndefined();
    } finally {
      delete deps.config.CLAUDE_CODE_OAUTH_TOKEN;
    }
  });

  it('gives a Codex API key run the gateway’s /openai base only, and the sandbox only the run token', async () => {
    const u = await setup({ anthropicKey: true });
    await saveOpenAIKey(u.userId);
    const run = await startOk(u, { provider: 'codex', accessMode: 'api_key' });
    const row = await rowOf(run.id);
    const { token } = await seedSandbox(deps, row.id);
    const res = await app.inject({
      method: 'POST',
      url: '/runner/v1/hello',
      headers: { authorization: `Bearer ${token}` },
      payload: { generation: 1 },
    });
    expect(res.statusCode).toBe(200);
    const config = res.json();
    expect(config.provider).toBe('codex');
    expect(config.gateway.openaiBaseUrl).toBe(
      `${deps.config.EGRESS_PUBLIC_URL.replace(/\/$/, '')}/openai`,
    );
    expect(config.gateway.anthropicBaseUrl).toBeNull();
    expect(res.body).not.toContain(OPENAI_KEY);

    const spec = sandboxSpec(deps.config, row, 1, token);
    expect(spec.env).toMatchObject({
      GX_RUN_TOKEN: token,
      OPENAI_BASE_URL: config.gateway.openaiBaseUrl,
      OPENAI_API_KEY: token,
    });
    expect(spec.env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(spec.env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(JSON.stringify(spec)).not.toContain(OPENAI_KEY);
    expect(JSON.stringify(spec)).not.toContain('sk-ant-test');
  });

  it('codex_access_missing for api_key without an OpenAI key', async () => {
    const u = await setup({ anthropicKey: true });
    const res = await start(u, { provider: 'codex', accessMode: 'api_key' });
    expect(res.result?.isError).toBe(true);
    expect(res.error).toMatchObject({
      code: 'codex_access_missing',
      message:
        'Add your OpenAI API key at http://app.test/settings, or start the run with accessMode "subscription".',
    });
    expect(await counts(u.userId)).toEqual({ runs: 0, ledger: 0 });
  });

  it('a Claude run still needs the Anthropic key: claude_access_missing', async () => {
    const u = await setup();
    await saveOpenAIKey(u.userId);
    const res = await start(u, { provider: 'claude', accessMode: 'api_key' });
    expect(res.error?.code).toBe('claude_access_missing');
  });
});

describe('start_run reviewers snapshot', () => {
  async function snapshot(runApiId: string) {
    const [row] = await deps.db
      .select({ reviewers: runRepos.reviewers })
      .from(runRepos)
      .where(eq(runRepos.runId, fromApiId('run', runApiId)));
    return row!.reviewers as {
      reviewers: { id: string; blockAt: string; files?: string[] }[];
    } | null;
  }
  async function repoIdOf(u: U) {
    const [r] = await deps.db
      .select({ id: repos.id })
      .from(repos)
      .where(eq(repos.fullName, u.repo));
    return r!.id;
  }
  const row = (repoId: string, reviewerId: string, extra = {}) => ({
    repoId,
    reviewerId,
    name: reviewerId,
    instructions: 'Check it.',
    repoFile: `${reviewerId}.md`,
    ...extra,
  });

  it('stores null without rows, then a frozen snapshot with them', async () => {
    const u = await setup();
    const first = await startOk(u);
    expect(await snapshot(first.id)).toBeNull();

    const repoId = await repoIdOf(u);
    await deps.db
      .insert(repoReviewers)
      .values([
        row(repoId, 'code'),
        row(repoId, 'tester'),
        row(repoId, 'docs', { block: 'advice', files: ['docs/**'] }),
      ]);
    await end(fromApiId('run', first.id), 'cancelled');
    const second = await startOk(u);
    const file = await snapshot(second.id);
    expect(file?.reviewers.map((r) => r.id)).toEqual([
      'code',
      'tester',
      'docs',
    ]);
    expect(file?.reviewers[2]).toMatchObject({
      blockAt: 'never',
      files: ['docs/**'],
    });

    await deps.db
      .update(repoReviewers)
      .set({ instructions: 'Changed.' })
      .where(eq(repoReviewers.repoId, repoId));
    await deps.db
      .delete(repoReviewers)
      .where(eq(repoReviewers.reviewerId, 'docs'));
    expect(await snapshot(second.id)).toEqual(file);
  });

  it('refuses an invalid snapshot with reviewers_invalid and writes nothing', async () => {
    const u = await setup();
    const repoId = await repoIdOf(u);
    await deps.db
      .insert(repoReviewers)
      .values([
        row(repoId, 'code'),
        row(repoId, 'tester'),
        row(repoId, 'bad', { repoFile: '' }),
      ]);
    const res = await start(u);
    expect(res.result?.isError).toBe(true);
    expect(res.error).toMatchObject({
      code: 'reviewers_invalid',
      details: { href: `/settings/repos/${u.repo}#reviewers` },
    });
    expect(res.error?.message).toContain(
      `Reviewer settings for ${u.repo} need fixing: `,
    );
    expect(await counts(u.userId)).toEqual({ runs: 0, ledger: 0 });
  });
});

describe('start_run over the sandbox cap (R5)', () => {
  let headroom: number;
  beforeEach(async () => {
    headroom = deps.config.SANDBOX_NEW_RUN_HEADROOM;
    deps.config.MAX_SANDBOXES = 2;
    deps.config.SANDBOX_NEW_RUN_HEADROOM = 0;
    // The cap counts across all runs: each test starts with every slot free.
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
      .where(inArray(sandboxes.status, ['creating', 'running', 'paused']));
    await deps.db.delete(sandboxRequests);
  });
  afterEach(() => {
    deps.config.MAX_SANDBOXES = 0;
    deps.config.SANDBOX_NEW_RUN_HEADROOM = headroom;
  });

  const rowOf = async (apiId: string) =>
    (await deps.db.select().from(runs).where(eq(runs.id, fromApiId('run', apiId))))[0]!;
  const sandboxesOf = (apiId: string) =>
    deps.db.select().from(sandboxes).where(eq(sandboxes.runId, fromApiId('run', apiId)));
  const status = async (u: U, apiId: string) => {
    const res = await mcpCall(app, u.key, 'get_run_status', { runId: apiId });
    expect(res.error).toBeUndefined();
    return res.result.structuredContent.run as Record<string, unknown> & {
      compute: { usedMs: number; counting: boolean };
    };
  };
  const detail = async (u: U, apiId: string) =>
    (
      await app.inject({
        method: 'GET',
        url: `/api/v1/runs/${apiId}`,
        headers: { cookie: u.cookie },
      })
    ).json().run;

  it('the third run is queued with queuePosition 1 and no sandbox, then starting once a slot frees', async () => {
    // API key runs: a subscription run's login sandbox never takes the last slot.
    const u = await setup({ anthropicKey: true });
    const a = await startOk(u, { accessMode: 'api_key' });
    const b = await startOk(u, { accessMode: 'api_key' });
    expect([a.status, b.status]).toEqual(['starting', 'starting']);

    const c = await start(u, { accessMode: 'api_key' });
    expect(c.error).toBeUndefined();
    const queued = c.result.structuredContent.run;
    expect(queued).toMatchObject({ status: 'queued', queuePosition: 1 });
    expect(queued.message).toContain('waiting for a free sandbox: 0 ahead of it');
    expect(await sandboxesOf(queued.id)).toEqual([]);
    const row = await rowOf(queued.id);
    expect(row.status).toBe('queued');
    expect(row.stepStartedAt).toBeNull();
    const [created] = await deps.db
      .select()
      .from(runEvents)
      .where(eq(runEvents.runId, row.id));
    expect(created).toMatchObject({ type: 'run.created', data: { status: 'queued' } });

    expect(await status(u, queued.id)).toMatchObject({
      status: 'queued',
      statusLabel: 'Queued',
      queuePosition: 1,
    });
    expect(await detail(u, queued.id)).toMatchObject({ status: 'queued', queuePosition: 1 });

    // A queued run holds the user's run slot: the Free plan's 4th run is refused.
    expect((await start(u)).error).toMatchObject({ code: 'active_run_limit' });

    // One sandbox is destroyed; the grant moves the queued run on and starts its step clock.
    deps.clock.advance(5 * 60_000);
    const [first] = await sandboxesOf(a.id);
    await deps.db
      .update(sandboxes)
      .set({ status: 'destroyed', destroyedAt: deps.clock.now() })
      .where(eq(sandboxes.id, first!.id));
    await grantSandboxes(deps);

    const after = await rowOf(queued.id);
    expect(after.status).toBe('starting');
    expect(after.stepStartedAt).toEqual(deps.clock.now());
    expect(await sandboxesOf(queued.id)).toMatchObject([{ status: 'creating', job: 'main' }]);
    expect(await status(u, queued.id)).toMatchObject({
      status: 'starting',
      queuePosition: null,
    });
    expect(await detail(u, queued.id)).toMatchObject({ queuePosition: null });
  });

  it('a run queued for 30 minutes: still queued after the watchdog, no step alert, no compute', async () => {
    // Another user's run waiting for GitHub holds both slots with paused sandboxes.
    const other = await seedRun(deps, { status: 'waiting_for_github' });
    await seedSandbox(deps, other.run.id, { status: 'paused', generation: 1 });
    await seedSandbox(deps, other.run.id, { status: 'paused', generation: 2 });
    const u = await setup();
    const run = await startOk(u);
    expect(run.status).toBe('queued');

    const spy = vi.spyOn(deps.logger, 'error');
    try {
      deps.clock.advance(30 * 60_000);
      await watchdog(deps);
      const alerts = spy.mock.calls
        .map(([o]) => o as { event?: string; check?: string; runId?: string })
        .filter((o) => o.event === 'ops_alert' && o.runId === fromApiId('run', run.id))
        .map((o) => o.check);
      // Only the operator's queue alert: no step deadline, no_worker or sign-in check.
      expect(alerts.filter((c) => c !== 'sandbox_queue_long')).toEqual([]);
    } finally {
      spy.mockRestore();
    }
    const row = await rowOf(run.id);
    expect(row).toMatchObject({ status: 'queued', computeCountingSince: null, computeUsedMs: 0 });
    expect(row.stepStartedAt).toBeNull();
    expect(await status(u, run.id)).toMatchObject({
      status: 'queued',
      queuePosition: 1,
      compute: { usedMs: 0, counting: false },
    });
    expect(await sandboxesOf(run.id)).toEqual([]);
  });
});

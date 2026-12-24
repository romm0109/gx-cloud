import {
  githubConnections,
  hourGrants,
  notifications,
  runs,
  trialClaims,
  userIdentities,
  users,
  withTx,
} from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { vi } from 'vitest';
import {
  createTestDeps,
  runJobsUntilIdle,
  signUpAndLogIn,
  TEST_START_TIME,
  type TestDeps,
} from '../../../test/helpers.js';
import { seedRun } from '../../../test/runs.js';
import { buildApp } from '../../app.js';
import { withGitHub } from './revocation.js';
import { notify } from '../notifications/service.js';
import { getGitHubToken } from './service.js';

let deps: TestDeps;
let app: FastifyInstance;
let nextGhId = 5000;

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
afterEach(() => vi.restoreAllMocks());

/** Seeds a fresh GitHub user in the fake. */
function seedGitHubUser() {
  const id = ++nextGhId;
  const user = {
    id,
    login: `octo-${id}`,
    token: `gho_secret_${id}_abcdefghij`,
  };
  deps.fakes.github.addUser(user);
  return user;
}

const rowFor = async (userId: string) =>
  (
    await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, userId))
  )[0];

async function startConnect(cookie: string, returnTo?: string) {
  const res = await app.inject({
    method: 'GET',
    url: `/api/v1/github/connect${returnTo ? `?returnTo=${returnTo}` : ''}`,
    headers: { cookie },
  });
  expect(res.statusCode).toBe(302);
  return new URL(res.headers.location as string);
}

/** Follows the fake's authorize page and returns the callback path with `code` and `state`. */
async function authorize(authorizeUrl: URL, asLogin: string): Promise<string> {
  deps.fakes.github.nextAuthorizeAs(asLogin);
  const res = await fetch(authorizeUrl, { redirect: 'manual' });
  expect(res.status).toBe(302);
  const back = new URL(res.headers.get('location')!);
  expect(back.origin + back.pathname).toBe(
    'http://api.test/api/v1/github/callback',
  );
  return back.pathname + back.search;
}

async function callback(cookie: string | null, path: string) {
  const res = await app.inject({
    method: 'GET',
    url: path,
    headers: cookie ? { cookie } : {},
  });
  expect(res.statusCode).toBe(302);
  return res.headers.location as string;
}

async function connect(cookie: string, ghLogin: string, returnTo?: string) {
  return callback(
    cookie,
    await authorize(await startConnect(cookie, returnTo), ghLogin),
  );
}

describe('connecting GitHub', () => {
  it('redirects to GitHub with the scopes, stores the token encrypted and shows the connection', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);

    const url = await startConnect(cookie);
    expect(url.origin).toBe(deps.fakes.github.webUrl);
    expect(url.pathname).toBe('/login/oauth/authorize');
    expect(url.searchParams.get('scope')).toBe('repo read:org workflow');
    expect(url.searchParams.get('state')).toBeTruthy();

    const location = await callback(cookie, await authorize(url, gh.login));
    expect(location).toBe(
      'http://app.test/settings?github_trial=granted#github',
    );
    expect(location).not.toContain(gh.token);

    const row = await rowFor(userId);
    expect(row).toMatchObject({
      githubUserId: gh.id,
      githubLogin: gh.login,
      status: 'active',
      scopes: ['repo', 'read:org', 'workflow'],
    });
    expect(row!.ciphertext.toString('utf8')).not.toContain(gh.token);
    expect(row!.ciphertext.toString('base64')).not.toContain(
      Buffer.from(gh.token).toString('base64'),
    );
    expect(await getGitHubToken(deps.db, userId)).toBe(gh.token);

    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/github/connection',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      connected: true,
      login: gh.login,
      status: 'active',
      scopes: ['repo', 'read:org', 'workflow'],
      missingScopes: [],
      connectedAt: TEST_START_TIME.toISOString(),
    });
    expect(res.body).not.toContain(gh.token);
  });

  it('reconnecting closes the user’s github_needed "Needs you" items', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await withTx(deps.db, (tx) =>
      notify(tx, deps, {
        userId,
        kind: 'github_needed',
        dedupeKey: `github_needed:${userId}`,
        text: 'Reconnect GitHub',
        href: '/settings#github',
      }),
    );
    await connect(cookie, gh.login);
    const [row] = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, userId));
    expect(row!.kind).toBe('github_needed');
    expect(row!.readAt?.toISOString()).toBe(TEST_START_TIME.toISOString());
  });

  it('reconnecting leaves open the github_needed of a run held because we lost access to its repo (R4.5)', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { run } = await seedRun(deps, { status: 'waiting_for_github' });
    await deps.db
      .update(runs)
      .set({
        userId,
        githubBlockedAt: TEST_START_TIME,
        githubHoldReason: 'repo_access_lost',
        githubHoldRepo: 'acme/api',
      })
      .where(eq(runs.id, run.id));
    await withTx(deps.db, async (tx) => {
      await notify(tx, deps, {
        userId,
        kind: 'github_needed',
        dedupeKey: `github_needed:${run.id}`,
        text: 'We lost access to acme/api. Restore access within 7 days to get your PRs.',
        href: '/runs/x',
        runId: run.id,
      });
      await notify(tx, deps, {
        userId,
        kind: 'github_needed',
        dedupeKey: `github_needed:${userId}`,
        text: 'Reconnect GitHub',
        href: '/settings#github',
      });
    });
    await connect(cookie, gh.login);
    const rows = await deps.db
      .select()
      .from(notifications)
      .where(eq(notifications.userId, userId));
    expect(rows.find((r) => r.runId === run.id)!.readAt).toBeNull();
    expect(rows.find((r) => r.runId === null)!.readAt).not.toBeNull();
  });

  it('shows not connected', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/github/connection',
      headers: { cookie },
    });
    expect(res.json()).toEqual({ connected: false });
  });

  it.each([
    ['', 'settings'],
    ['?returnTo=onboarding', 'onboarding'],
  ])('without a session, connect%s goes to the log-in page', async (query, page) => {
    const res = await app.inject({
      method: 'GET',
      url: `/api/v1/github/connect${query}`,
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(
      `http://app.test/login?auth_error=logged_out&provider=github&next=%2F${page}`,
    );
  });

  it('returnTo=onboarding redirects to /onboarding', async () => {
    const gh = seedGitHubUser();
    const { cookie } = await signUpAndLogIn(app, deps);
    expect(await connect(cookie, gh.login, 'onboarding')).toBe(
      'http://app.test/onboarding?github_trial=granted',
    );
  });

  it('the callback without a session redirects to log in', async () => {
    const gh = seedGitHubUser();
    const { cookie } = await signUpAndLogIn(app, deps);
    const path = await authorize(await startConnect(cookie), gh.login);
    expect(await callback(null, path)).toBe('http://app.test/login');
  });

  it('a tampered state → expired', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const url = await startConnect(cookie);
    const state = url.searchParams.get('state')!;
    url.searchParams.set('state', `${state.slice(0, -4)}AAAA`);
    expect(await callback(cookie, await authorize(url, gh.login))).toBe(
      'http://app.test/settings?github_error=expired#github',
    );
    expect(await rowFor(userId)).toBeUndefined();
  });

  it('an expired state → expired', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const path = await authorize(
      await startConnect(cookie, 'onboarding'),
      gh.login,
    );
    deps.clock.advance(11 * 60_000);
    expect(await callback(cookie, path)).toBe(
      'http://app.test/onboarding?github_error=expired',
    );
    expect(await rowFor(userId)).toBeUndefined();
  });

  it("a state from another user's session → expired", async () => {
    const gh = seedGitHubUser();
    const a = await signUpAndLogIn(app, deps);
    const b = await signUpAndLogIn(app, deps);
    const path = await authorize(await startConnect(a.cookie), gh.login);
    expect(await callback(b.cookie, path)).toBe(
      'http://app.test/settings?github_error=expired#github',
    );
    expect(await rowFor(b.userId)).toBeUndefined();
  });

  it('error=access_denied → denied', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const state = (await startConnect(cookie)).searchParams.get('state')!;
    expect(
      await callback(
        cookie,
        `/api/v1/github/callback?error=access_denied&state=${encodeURIComponent(state)}`,
      ),
    ).toBe('http://app.test/settings?github_error=denied#github');
  });

  it('GitHub failing → github_unavailable', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const path = await authorize(await startConnect(cookie), gh.login);
    vi.spyOn(deps.github, 'getUser').mockRejectedValueOnce(
      Object.assign(new Error('down'), { status: 502 }),
    );
    expect(await callback(cookie, path)).toBe(
      'http://app.test/settings?github_error=github_unavailable#github',
    );
    expect(await rowFor(userId)).toBeUndefined();
  });

  it('a fresh connect grants the trial; a reconnect of the own claim says nothing', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps, {
      grantHours: 0,
    });
    expect(await connect(cookie, gh.login)).toBe(
      'http://app.test/settings?github_trial=granted#github',
    );
    const grants = await deps.db
      .select()
      .from(hourGrants)
      .where(eq(hourGrants.userId, userId));
    expect(grants).toHaveLength(1);
    expect(grants[0]).toMatchObject({ kind: 'trial', ms: 36_000_000 });
    expect(await connect(cookie, gh.login)).toBe(
      'http://app.test/settings#github',
    );
    expect(
      await deps.db
        .select()
        .from(hourGrants)
        .where(eq(hourGrants.userId, userId)),
    ).toHaveLength(1);
  });

  it('a GitHub id whose claim belongs to a deleted account → already_claimed, no grant', async () => {
    const gh = seedGitHubUser();
    await deps.db
      .insert(trialClaims)
      .values({ githubUserId: gh.id, userId: null });
    const { cookie, userId } = await signUpAndLogIn(app, deps, {
      grantHours: 0,
    });
    expect(await connect(cookie, gh.login)).toBe(
      'http://app.test/settings?github_trial=already_claimed#github',
    );
    expect(
      await deps.db
        .select()
        .from(hourGrants)
        .where(eq(hourGrants.userId, userId)),
    ).toHaveLength(0);
  });

  it('one gx account per GitHub account: a second link → already_linked', async () => {
    const gh = seedGitHubUser();
    const first = await signUpAndLogIn(app, deps);
    const second = await signUpAndLogIn(app, deps);
    await connect(first.cookie, gh.login);
    expect(await connect(second.cookie, gh.login)).toBe(
      'http://app.test/settings?github_error=already_linked#github',
    );
    expect(await rowFor(second.userId)).toBeUndefined();
    expect(await rowFor(first.userId)).toMatchObject({
      githubLogin: gh.login,
      status: 'active',
    });
  });

  it('reconnecting the same account updates the row and makes it active again', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await connect(cookie, gh.login);
    await deps.db
      .update(githubConnections)
      .set({ status: 'revoked', scopes: ['repo'] })
      .where(eq(githubConnections.userId, userId));
    const res = await app.inject({
      method: 'GET',
      url: '/api/v1/github/connection',
      headers: { cookie },
    });
    expect(res.json()).toMatchObject({
      status: 'revoked',
      missingScopes: ['read:org', 'workflow'],
    });
    await connect(cookie, gh.login);
    expect(await rowFor(userId)).toMatchObject({
      status: 'active',
      scopes: ['repo', 'read:org', 'workflow'],
    });
  });
});

describe('disconnecting GitHub', () => {
  it('deletes the row and a job revokes the grant on GitHub', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await connect(cookie, gh.login);
    const revoke = vi.spyOn(deps.github, 'revokeGrant');

    const res = await app.inject({
      method: 'DELETE',
      url: '/api/v1/github/connection',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    expect(await rowFor(userId)).toBeUndefined();
    const { rows } = await deps.pool.query<{ payload: string }>(
      `select j.payload::text as payload from graphile_worker._private_jobs j
       join graphile_worker._private_tasks t on t.id = j.task_id where t.identifier = 'revoke_github'`,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).not.toContain(gh.token);

    await runJobsUntilIdle(deps);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith(gh.token);
    expect(await deps.github.checkToken(gh.token)).toBe('revoked');
  });

  it('without a connection is a 204 and queues nothing', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const revoke = vi.spyOn(deps.github, 'revokeGrant');
    const res = await app.inject({
      method: 'DELETE',
      url: '/api/v1/github/connection',
      headers: { cookie },
    });
    expect(res.statusCode).toBe(204);
    await runJobsUntilIdle(deps);
    expect(revoke).not.toHaveBeenCalled();
  });
});

describe('disconnecting GitHub as the last sign-in method', () => {
  const noPassword = (userId: string) =>
    deps.db
      .update(users)
      .set({ passwordHash: null })
      .where(eq(users.id, userId));
  const disconnect = (cookie: string) =>
    app.inject({
      method: 'DELETE',
      url: '/api/v1/github/connection',
      headers: { cookie },
    });

  it('refuses with 409 last_sign_in_method and keeps the connection', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await connect(cookie, gh.login);
    await noPassword(userId);
    const res = await disconnect(cookie);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toMatchObject({
      code: 'last_sign_in_method',
      message:
        "Set a password or link Google first, or you won't be able to log in.",
    });
    expect(await rowFor(userId)).toBeDefined();
  });

  it('is a 204 when a Google identity remains', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await connect(cookie, gh.login);
    await noPassword(userId);
    await deps.db.insert(userIdentities).values({
      userId,
      provider: 'google',
      subject: `g-${userId}`,
      email: 'g@test.dev',
    });
    expect((await disconnect(cookie)).statusCode).toBe(204);
    expect(await rowFor(userId)).toBeUndefined();
  });
});

describe('getGitHubToken and withGitHub', () => {
  it('a GitHub 401 marks the connection revoked and throws 409 github_revoked', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await connect(cookie, gh.login);
    deps.fakes.github.revokeToken(gh.token);

    await expect(
      withGitHub(deps, userId, (t) => deps.github.getUser(t)),
    ).rejects.toMatchObject({
      status: 409,
      code: 'github_revoked',
    });
    expect((await rowFor(userId))!.status).toBe('revoked');
    await expect(getGitHubToken(deps.db, userId)).rejects.toMatchObject({
      status: 409,
      code: 'github_revoked',
    });
  });

  it('withGitHub passes the token and the result through', async () => {
    const gh = seedGitHubUser();
    const { cookie, userId } = await signUpAndLogIn(app, deps);
    await connect(cookie, gh.login);
    expect(
      await withGitHub(deps, userId, (t) => deps.github.getUser(t)),
    ).toEqual({ id: gh.id, login: gh.login });
  });

  it('getGitHubToken without a connection → 409 github_not_connected', async () => {
    const { userId } = await signUpAndLogIn(app, deps);
    await expect(getGitHubToken(deps.db, userId)).rejects.toMatchObject({
      status: 409,
      code: 'github_not_connected',
      message: 'Connect GitHub in Settings › GitHub first.',
    });
  });
});

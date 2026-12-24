import {
  githubConnections,
  repos,
  repoSecrets,
  repoSetups,
} from '@graph-execution-cloud/db';
import { fromApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { findSelectedRepos, getRepoSecrets, getSavedSetup } from './service.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 7000;

beforeAll(async () => {
  deps = await createTestDeps();
  app = await buildApp(deps);
  await app.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

/**
 * A gx user connected to a fresh GitHub user, who can see `<owner>/api` (push, with a
 * `develop` branch), `<owner>/web` (read-only) and `<owner>/public` (public, not theirs).
 */
async function connectedUser() {
  const id = ++n;
  const gh = { id, login: `octo-${id}`, token: `gho_repos_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const owner = `org-${id}`;
  await deps.fakes.github.addRepo({
    owner,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  await deps.fakes.github.commit(
    `${owner}/api`,
    'develop',
    { 'dev.txt': 'x' },
    'develop',
  );
  await deps.fakes.github.addRepo({
    owner,
    name: 'web',
    access: { [gh.login]: 'pull' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const { ciphertext, keyVersion } = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext,
    encryptionKeyVersion: keyVersion,
    scopes: ['repo', 'read:org'],
  });
  return { cookie, userId, owner, gh };
}

function api(
  cookie: string,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  payload?: unknown,
) {
  return app.inject({
    method,
    url,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload: payload as object }),
  });
}

async function select(cookie: string, fullName: string) {
  const res = await api(cookie, 'POST', '/api/v1/repos', { fullName });
  expect(res.statusCode).toBe(201);
  return res.json();
}

describe('choosing repos', () => {
  it('lists the GitHub repos live and marks the selected ones', async () => {
    const u = await connectedUser();
    await select(u.cookie, `${u.owner}/api`);
    const res = await api(u.cookie, 'GET', '/api/v1/github/repos');
    expect(res.statusCode).toBe(200);
    const items = res
      .json()
      .items.filter((r: { fullName: string }) =>
        r.fullName.startsWith(u.owner),
      );
    expect(items).toEqual([
      expect.objectContaining({
        fullName: `${u.owner}/api`,
        selected: true,
        canPush: true,
        isPrivate: true,
      }),
      expect.objectContaining({
        fullName: `${u.owner}/web`,
        selected: false,
        canPush: false,
      }),
    ]);
  });

  it('selecting twice keeps one row', async () => {
    const u = await connectedUser();
    const a = await select(u.cookie, `${u.owner}/api`);
    const b = await select(u.cookie, `${u.owner}/API`);
    expect(b.id).toBe(a.id);
    expect(a).toMatchObject({
      fullName: `${u.owner}/api`,
      defaultBaseBranch: null,
      allowedHosts: [],
      secrets: [],
      setup: null,
      status: 'active',
    });
    expect(a.id).toMatch(/^repo_[0-9a-f]{32}$/);
    const rows = await deps.db
      .select()
      .from(repos)
      .where(eq(repos.userId, u.userId));
    expect(rows).toHaveLength(1);
    const list = await api(u.cookie, 'GET', '/api/v1/repos');
    expect(list.json().items).toHaveLength(1);
  });

  it('refuses a repo GitHub does not know', async () => {
    const u = await connectedUser();
    const res = await api(u.cookie, 'POST', '/api/v1/repos', {
      fullName: `${u.owner}/nope`,
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('github_repo_not_found');
  });

  it('needs a GitHub connection', async () => {
    const { cookie } = await signUpAndLogIn(app, deps);
    const list = await api(cookie, 'GET', '/api/v1/github/repos');
    expect(list.statusCode).toBe(409);
    expect(list.json().error.code).toBe('github_not_connected');
    const sel = await api(cookie, 'POST', '/api/v1/repos', {
      fullName: 'acme/api',
    });
    expect(sel.statusCode).toBe(409);
    expect(sel.json().error.code).toBe('github_not_connected');
  });

  it('requires login', async () => {
    const res = await app.inject({ method: 'GET', url: '/api/v1/repos' });
    expect(res.statusCode).toBe(401);
  });

  it('gets a repo by name, case-insensitively, and 404s for one not selected', async () => {
    const u = await connectedUser();
    const repo = await select(u.cookie, `${u.owner}/api`);
    const res = await api(
      u.cookie,
      'GET',
      `/api/v1/repos/by-name/${u.owner.toUpperCase()}/api`,
    );
    expect(res.statusCode).toBe(200);
    expect(res.json().id).toBe(repo.id);
    const missing = await api(
      u.cookie,
      'GET',
      `/api/v1/repos/by-name/${u.owner}/web`,
    );
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toMatchObject({
      code: 'repo_not_selected',
      message: `${u.owner}/web isn't one of your repos in gx Cloud. Choose it in Settings › GitHub.`,
    });
  });
});

describe('repo settings', () => {
  it('saves a base branch that exists and refuses one that does not', async () => {
    const u = await connectedUser();
    const repo = await select(u.cookie, `${u.owner}/api`);
    const ok = await api(u.cookie, 'PATCH', `/api/v1/repos/${repo.id}`, {
      defaultBaseBranch: 'develop',
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().defaultBaseBranch).toBe('develop');

    const bad = await api(u.cookie, 'PATCH', `/api/v1/repos/${repo.id}`, {
      defaultBaseBranch: 'nope',
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatchObject({
      code: 'branch_not_found',
      message: `nope doesn't exist in ${u.owner}/api.`,
    });

    const cleared = await api(u.cookie, 'PATCH', `/api/v1/repos/${repo.id}`, {
      defaultBaseBranch: '',
    });
    expect(cleared.json().defaultBaseBranch).toBeNull();
  });

  it('validates and lowercases allowed hosts, at most 10', async () => {
    const u = await connectedUser();
    const repo = await select(u.cookie, `${u.owner}/api`);
    const ok = await api(u.cookie, 'PATCH', `/api/v1/repos/${repo.id}`, {
      allowedHosts: ['NPM.Acme.Dev', 'registry.acme.dev:8443'],
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().allowedHosts).toEqual([
      'npm.acme.dev',
      'registry.acme.dev:8443',
    ]);

    const internal = await api(u.cookie, 'PATCH', `/api/v1/repos/${repo.id}`, {
      allowedHosts: ['db.internal'],
    });
    expect(internal.statusCode).toBe(400);
    expect(internal.json().error).toMatchObject({
      code: 'invalid_request',
      details: { host: 'db.internal' },
    });

    const own = await api(u.cookie, 'PATCH', `/api/v1/repos/${repo.id}`, {
      allowedHosts: ['egress.test'],
    });
    expect(own.statusCode).toBe(400);

    const eleven = Array.from({ length: 11 }, (_, i) => `h${i}.acme.dev`);
    const tooMany = await api(u.cookie, 'PATCH', `/api/v1/repos/${repo.id}`, {
      allowedHosts: eleven,
    });
    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.json().error).toMatchObject({
      message: 'You can add at most 10 hosts.',
      details: { host: 'h10.acme.dev' },
    });

    const after = await api(u.cookie, 'GET', `/api/v1/repos/${repo.id}`);
    expect(after.json().allowedHosts).toEqual([
      'npm.acme.dev',
      'registry.acme.dev:8443',
    ]);
  });

  it('stores secrets encrypted, lists names only and refuses bad names and values', async () => {
    const u = await connectedUser();
    const repo = await select(u.cookie, `${u.owner}/api`);
    const url = (name: string) => `/api/v1/repos/${repo.id}/secrets/${name}`;

    const badName = await api(u.cookie, 'PUT', url('stripe'), { value: 'x' });
    expect(badName.statusCode).toBe(400);
    const reserved = await api(u.cookie, 'PUT', url('GX_TOKEN'), {
      value: 'x',
    });
    expect(reserved.statusCode).toBe(400);

    const tooBig = await api(u.cookie, 'PUT', url('BIG'), {
      value: 'a'.repeat(64 * 1024 + 1),
    });
    expect(tooBig.statusCode).toBe(400);
    expect(tooBig.json().error.code).toBe('invalid_secret_value');
    const max = await api(u.cookie, 'PUT', url('MAX'), {
      value: 'a'.repeat(64 * 1024),
    });
    expect(max.statusCode).toBe(204);

    const value = 'sk_test_supersecret_123';
    expect(
      (await api(u.cookie, 'PUT', url('STRIPE_TEST_KEY'), { value: 'old' }))
        .statusCode,
    ).toBe(204);
    expect(
      (await api(u.cookie, 'PUT', url('STRIPE_TEST_KEY'), { value }))
        .statusCode,
    ).toBe(204);

    const id = fromApiId('repo', repo.id);
    const rows = await deps.db
      .select()
      .from(repoSecrets)
      .where(eq(repoSecrets.repoId, id));
    expect(rows).toHaveLength(2);
    for (const r of rows)
      expect(r.ciphertext.toString('utf8')).not.toContain(value);

    const got = await api(u.cookie, 'GET', `/api/v1/repos/${repo.id}`);
    expect(got.body).not.toContain(value);
    expect(got.json().secrets.map((s: { name: string }) => s.name)).toEqual([
      'MAX',
      'STRIPE_TEST_KEY',
    ]);
    expect(Object.keys(got.json().secrets[0])).toEqual(['name', 'updatedAt']);

    expect(await getRepoSecrets(deps.db, id)).toMatchObject({
      STRIPE_TEST_KEY: value,
    });

    expect((await api(u.cookie, 'DELETE', url('MAX'))).statusCode).toBe(204);
    expect(Object.keys(await getRepoSecrets(deps.db, id))).toEqual([
      'STRIPE_TEST_KEY',
    ]);
  });

  it("refuses another user's repo id", async () => {
    const a = await connectedUser();
    const b = await connectedUser();
    const repo = await select(a.cookie, `${a.owner}/api`);
    for (const [method, url, payload] of [
      ['GET', `/api/v1/repos/${repo.id}`],
      ['PATCH', `/api/v1/repos/${repo.id}`, { allowedHosts: [] }],
      ['DELETE', `/api/v1/repos/${repo.id}`],
      ['PUT', `/api/v1/repos/${repo.id}/secrets/KEY`, { value: 'x' }],
      ['DELETE', `/api/v1/repos/${repo.id}/secrets/KEY`],
      ['DELETE', `/api/v1/repos/${repo.id}/setup`],
      ['DELETE', `/api/v1/repos/repo_nothex/setup`],
    ] as const) {
      const res = await api(b.cookie, method, url, payload);
      expect(res.statusCode, `${method} ${url}`).toBe(404);
      expect(res.json().error.code).toBe('repo_not_selected');
    }
    expect(
      await deps.db.select().from(repos).where(eq(repos.userId, a.userId)),
    ).toHaveLength(1);
  });

  it('clears the saved setup', async () => {
    const u = await connectedUser();
    const repo = await select(u.cookie, `${u.owner}/api`);
    const id = fromApiId('repo', repo.id);
    await deps.db.insert(repoSetups).values({
      repoId: id,
      spec: { install: ['pnpm install'], test: ['pnpm test'] },
      specVersion: 1,
    });
    expect(await getSavedSetup(deps.db, id)).toEqual({
      spec: { install: ['pnpm install'], test: ['pnpm test'] },
      specVersion: 1,
    });
    const got = await api(u.cookie, 'GET', `/api/v1/repos/${repo.id}`);
    expect(got.json().setup).toMatchObject({
      spec: { install: ['pnpm install'], test: ['pnpm test'] },
    });

    expect(
      (await api(u.cookie, 'DELETE', `/api/v1/repos/${repo.id}/setup`))
        .statusCode,
    ).toBe(204);
    expect(await getSavedSetup(deps.db, id)).toBeNull();
  });

  it('unselecting removes the repo, its secrets and its saved setup', async () => {
    const u = await connectedUser();
    const repo = await select(u.cookie, `${u.owner}/api`);
    const id = fromApiId('repo', repo.id);
    await api(u.cookie, 'PUT', `/api/v1/repos/${repo.id}/secrets/KEY`, {
      value: 'v',
    });
    await deps.db
      .insert(repoSetups)
      .values({ repoId: id, spec: {}, specVersion: 1 });

    expect(
      (await api(u.cookie, 'DELETE', `/api/v1/repos/${repo.id}`)).statusCode,
    ).toBe(204);
    expect(
      await deps.db.select().from(repos).where(eq(repos.id, id)),
    ).toHaveLength(0);
    expect(
      await deps.db
        .select()
        .from(repoSecrets)
        .where(eq(repoSecrets.repoId, id)),
    ).toHaveLength(0);
    expect(await getSavedSetup(deps.db, id)).toBeNull();
    const list = await api(u.cookie, 'GET', '/api/v1/github/repos');
    expect(
      list
        .json()
        .items.find(
          (r: { fullName: string }) => r.fullName === `${u.owner}/api`,
        ).selected,
    ).toBe(false);
  });
});

describe('findSelectedRepos', () => {
  it('finds names case-insensitively and reports the missing ones', async () => {
    const u = await connectedUser();
    await deps.fakes.github.addRepo({
      owner: 'acme',
      name: 'api',
      access: { [u.gh.login]: 'push' },
    });
    await select(u.cookie, 'acme/api');
    const { found, missing } = await findSelectedRepos(deps.db, u.userId, [
      'ACME/API',
      'acme/none',
    ]);
    expect(found).toEqual([
      expect.objectContaining({
        fullName: 'acme/api',
        defaultBaseBranch: null,
        allowedHosts: [],
        status: 'active',
      }),
    ]);
    expect(missing).toEqual(['acme/none']);
  });
});

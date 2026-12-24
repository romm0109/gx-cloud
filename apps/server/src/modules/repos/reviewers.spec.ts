import { githubConnections, repoReviewers } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { GitHubTokenRevokedError } from '../../providers/github/types.js';

let deps: TestDeps;
let app: FastifyInstance;
let n = 9000;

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

async function repoOf(u: Awaited<ReturnType<typeof connectedUser>>) {
  const res = await api(u.cookie, 'POST', '/api/v1/repos', {
    fullName: `${u.owner}/api`,
  });
  expect(res.statusCode).toBe(201);
  return res.json().id as string;
}

async function setup() {
  const u = await connectedUser();
  const repoId = await repoOf(u);
  const base = `/api/v1/repos/${repoId}/reviewers`;
  return { u, repoId, base };
}

describe('reviewers API', () => {
  it('lists the two built-ins when there are no rows', async () => {
    const { u, base } = await setup();
    const res = await api(u.cookie, 'GET', base);
    expect(res.statusCode).toBe(200);
    const { items } = res.json();
    expect(items.map((i: { id: string }) => i.id)).toEqual(['code', 'tester']);
    for (const i of items) {
      expect(i).toMatchObject({
        builtin: true,
        customized: false,
        instructions: '',
        createdAt: null,
        enabled: true,
        block: 'block',
        files: [],
      });
      expect(i.defaultInstructions.length).toBeGreaterThan(0);
    }
  });

  it('customizes and resets a built-in', async () => {
    const { u, base } = await setup();
    const p = await api(u.cookie, 'PATCH', `${base}/code`, {
      instructions: 'Use Result types',
    });
    expect(p.statusCode).toBe(200);
    expect(p.json()).toMatchObject({
      id: 'code',
      customized: true,
      instructions: 'Use Result types',
    });
    const del = await api(u.cookie, 'DELETE', `${base}/code`);
    expect(del.statusCode).toBe(204);
    let list = (await api(u.cookie, 'GET', base)).json().items;
    expect(list[0]).toMatchObject({ id: 'code', customized: false });

    await api(u.cookie, 'PATCH', `${base}/code`, { instructions: 'x' });
    const reset = await api(u.cookie, 'PATCH', `${base}/code`, {
      instructions: '  ',
    });
    expect(reset.statusCode).toBe(200);
    list = (await api(u.cookie, 'GET', base)).json().items;
    expect(list[0]).toMatchObject({ customized: false, instructions: '' });
    expect((await api(u.cookie, 'DELETE', `${base}/tester`)).statusCode).toBe(
      204,
    );
  });

  it('locks every built-in field but the instructions', async () => {
    const { u, base } = await setup();
    const res = await api(u.cookie, 'PATCH', `${base}/tester`, {
      enabled: false,
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('builtin_reviewer_locked');
  });

  it('creates custom reviewers with unique ids', async () => {
    const { u, base } = await setup();
    const a = await api(u.cookie, 'POST', base, {
      name: 'Security',
      instructions: 'Look for vulnerabilities',
    });
    expect(a.statusCode).toBe(201);
    expect(a.json()).toMatchObject({
      id: 'security',
      builtin: false,
      block: 'advice',
      enabled: true,
      repoFile: 'SECURITY_REVIEW.md',
      customized: true,
      defaultInstructions: null,
    });
    const b = await api(u.cookie, 'POST', base, {
      name: 'Security',
      instructions: 'again',
    });
    expect(b.json().id).toBe('security-2');
    const list = (await api(u.cookie, 'GET', base)).json().items;
    expect(list.map((i: { id: string }) => i.id)).toEqual([
      'code',
      'tester',
      'security',
      'security-2',
    ]);
  });

  it('updates and deletes a custom reviewer', async () => {
    const { u, base } = await setup();
    await api(u.cookie, 'POST', base, { name: 'Perf', instructions: 'fast' });
    const p = await api(u.cookie, 'PATCH', `${base}/perf`, {
      name: 'Performance',
      block: 'block',
      enabled: false,
      files: ['src/**'],
    });
    expect(p.statusCode).toBe(200);
    expect(p.json()).toMatchObject({
      id: 'perf',
      name: 'Performance',
      block: 'block',
      enabled: false,
      files: ['src/**'],
    });
    expect((await api(u.cookie, 'DELETE', `${base}/perf`)).statusCode).toBe(
      204,
    );
    const gone = await api(u.cookie, 'DELETE', `${base}/perf`);
    expect(gone.statusCode).toBe(404);
  });

  it('allows up to 5 custom reviewers', async () => {
    const { u, base } = await setup();
    for (let i = 0; i < 5; i++) {
      const r = await api(u.cookie, 'POST', base, {
        name: `Rev ${i}`,
        instructions: 'x',
      });
      expect(r.statusCode).toBe(201);
    }
    const sixth = await api(u.cookie, 'POST', base, {
      name: 'Six',
      instructions: 'x',
    });
    expect(sixth.statusCode).toBe(422);
    expect(sixth.json().error).toMatchObject({
      code: 'too_many_reviewers',
      message: 'A repo can have up to 5 custom reviewers.',
    });
  });

  it('rejects invalid reviewers', async () => {
    const { u, base } = await setup();
    await api(u.cookie, 'POST', base, {
      name: 'Sec',
      instructions: 'x',
      repoFile: 'SEC.md',
    });
    const bad = [
      { name: 'A', instructions: 'x', repoFile: 'REVIEW.md' },
      { name: 'A', instructions: 'x', repoFile: 'sec.MD' },
      { name: 'A', instructions: 'x', repoFile: 'sec.md' },
      { name: '  ', instructions: 'x' },
      { name: 'A', instructions: ' ' },
      { name: 'A', instructions: 'x', files: ['src/[ab]'] },
    ];
    for (const body of bad) {
      const res = await api(u.cookie, 'POST', base, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(422);
      expect(res.json().error.code).toBe('reviewer_invalid');
    }
    const upd = await api(u.cookie, 'PATCH', `${base}/sec`, {
      repoFile: 'TESTING.md',
    });
    expect(upd.statusCode).toBe(422);
    expect(upd.json().error.code).toBe('reviewer_invalid');
    const rows = await deps.db.select().from(repoReviewers);
    expect(rows.filter((r) => r.name === 'A')).toEqual([]);
  });

  it('404s for an unknown reviewer and another user’s repo', async () => {
    const { u, base } = await setup();
    for (const [m, url] of [
      ['PATCH', `${base}/nope`],
      ['DELETE', `${base}/nope`],
      ['GET', `${base}/nope/repo-file`],
    ] as const) {
      const res = await api(u.cookie, m, url, m === 'PATCH' ? {} : undefined);
      expect(res.statusCode).toBe(404);
      expect(res.json().error.code).toBe('reviewer_not_found');
    }
    const other = await connectedUser();
    const res = await api(other.cookie, 'GET', base);
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('repo_not_selected');
  });
});

describe('reviewer repo file', () => {
  it('returns found, with the content and edit link', async () => {
    const { u, base } = await setup();
    await deps.fakes.github.commit(
      `${u.owner}/api`,
      'main',
      { 'REVIEW.md': 'Be strict\n' },
      'add',
    );
    const res = await api(u.cookie, 'GET', `${base}/code/repo-file`);
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ status: 'found', content: 'Be strict\n' });
    expect(body.viewUrl).toMatch(
      new RegExp(`/${u.owner}/api/blob/main/REVIEW\\.md$`),
    );
    expect(body.editUrl).toMatch(
      new RegExp(`/${u.owner}/api/edit/main/REVIEW\\.md$`),
    );
  });

  it('returns missing, with a create link', async () => {
    const { u, base } = await setup();
    const res = await api(u.cookie, 'GET', `${base}/tester/repo-file`);
    expect(res.json()).toMatchObject({ status: 'missing', content: null });
    expect(res.json().editUrl).toMatch(/\/new\/main\?filename=TESTING\.md$/);
  });

  it('returns error when GitHub fails, and cuts long content', async () => {
    const { u, base } = await setup();
    const spy = vi
      .spyOn(deps.github, 'getFileContent')
      .mockRejectedValueOnce(new Error('boom'));
    const res = await api(u.cookie, 'GET', `${base}/code/repo-file`);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: 'error', content: null });
    spy.mockResolvedValueOnce({ content: 'a'.repeat(200 * 1024) });
    const big = await api(u.cookie, 'GET', `${base}/code/repo-file`);
    expect(big.json().content).toHaveLength(100 * 1024);
    spy.mockRestore();
  });

  it('a 401 revokes the connection and answers 409 github_revoked', async () => {
    const { u, base } = await setup();
    const spy = vi
      .spyOn(deps.github, 'getFileContent')
      .mockRejectedValueOnce(new GitHubTokenRevokedError());
    const res = await api(u.cookie, 'GET', `${base}/code/repo-file`);
    spy.mockRestore();
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('github_revoked');
    const [conn] = await deps.db
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, u.userId));
    expect(conn!.status).toBe('revoked');
  });
});

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../git.js';
import { startFakeGitHub, type FakeGitHub } from './index.js';

const TOKEN = 'gho_alice_token';

describe('fake GitHub', () => {
  let gh: FakeGitHub;
  let work: string;

  beforeAll(async () => {
    gh = await startFakeGitHub({ clientId: 'cid', clientSecret: 'csecret' });
    gh.addUser({ id: 1, login: 'alice', token: TOKEN });
    gh.addUser({
      id: 2,
      login: 'bob',
      token: 'gho_bob_token',
      emails: [{ email: 'bob@example.com', primary: true, verified: true }],
    });
    gh.addOrg({ login: 'acme' });
    await gh.addRepo({
      owner: 'acme',
      name: 'api',
      access: { alice: 'push', bob: 'pull' },
      files: { 'a.txt': 'A\n' },
    });
    work = mkdtempSync(join(tmpdir(), 'fake-github-spec-'));
  });

  afterAll(async () => {
    await gh.close();
    rmSync(work, { recursive: true, force: true });
  });

  const api = (path: string, token = TOKEN, init: RequestInit = {}) =>
    fetch(`${gh.apiUrl}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
    });

  it('clones and pushes over HTTP with x-access-token', async () => {
    const port = new URL(gh.url).port;
    const dir = join(work, 'clone');
    await git([
      'clone',
      '--quiet',
      `http://x-access-token:${TOKEN}@127.0.0.1:${port}/acme/api.git`,
      dir,
    ]);
    writeFileSync(join(dir, 'b.txt'), 'B\n');
    await git(['checkout', '--quiet', '-b', 'feature'], { cwd: dir });
    await git(['add', '-A'], { cwd: dir });
    await git(['commit', '--quiet', '-m', 'add b'], { cwd: dir });
    await git(['push', '--quiet', 'origin', 'feature'], { cwd: dir });
    const local = (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
    expect(await gh.branchSha('acme/api', 'feature')).toBe(local);
    expect(await gh.readFile('acme/api', 'feature', 'b.txt')).toBe('B\n');
    expect((await gh.listFiles('acme/api', 'feature')).sort()).toEqual([
      'a.txt',
      'b.txt',
    ]);
  });

  it('refuses clone or push without a valid token', async () => {
    const port = new URL(gh.url).port;
    await expect(
      git([
        'clone',
        '--quiet',
        `http://127.0.0.1:${port}/acme/api.git`,
        join(work, 'no-token'),
      ]),
    ).rejects.toThrow();
    const res = await fetch(
      `${gh.url}/acme/api.git/info/refs?service=git-receive-pack`,
    );
    expect(res.status).toBe(401);
    expect(res.headers.get('www-authenticate')).toMatch(/^Basic/);
  });

  it('refuses a push from a user with pull access only', async () => {
    const port = new URL(gh.url).port;
    const dir = join(work, 'bob');
    await git([
      'clone',
      '--quiet',
      `http://x-access-token:gho_bob_token@127.0.0.1:${port}/acme/api.git`,
      dir,
    ]);
    await git(['commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: dir });
    await expect(
      git(['push', '--quiet', 'origin', 'HEAD:refs/heads/bob'], { cwd: dir }),
    ).rejects.toThrow();
  });

  it('lists the repos with permissions', async () => {
    const res = await api('/user/repos?per_page=50');
    expect(res.status).toBe(200);
    const repos = (await res.json()) as Array<{
      full_name: string;
      permissions: { push: boolean };
      owner: { type: string };
    }>;
    expect(repos).toEqual([
      expect.objectContaining({
        full_name: 'acme/api',
        permissions: expect.objectContaining({ push: true }),
        owner: { login: 'acme', type: 'Organization' },
      }),
    ]);
    const bob = (await (
      await api('/user/repos', 'gho_bob_token')
    ).json()) as Array<{ permissions: { push: boolean } }>;
    expect(bob[0]!.permissions.push).toBe(false);
  });

  it('paginates with a Link header', async () => {
    await gh.addRepo({
      owner: 'alice',
      name: 'one',
      access: { alice: 'push' },
    });
    await gh.addRepo({
      owner: 'alice',
      name: 'two',
      access: { alice: 'push' },
    });
    const res = await api('/user/repos?per_page=2&page=1');
    expect(((await res.json()) as unknown[]).length).toBe(2);
    expect(res.headers.get('link')).toContain('rel="next"');
    const res2 = await api('/user/repos?per_page=2&page=2');
    expect(((await res2.json()) as unknown[]).length).toBe(1);
    expect(res2.headers.get('link') ?? '').not.toContain('rel="next"');
  });

  it('serves user, branch and repo lookups, and 401 for a bad token', async () => {
    expect(await (await api('/user')).json()).toMatchObject({
      id: 1,
      login: 'alice',
    });
    expect((await api('/user', 'nope')).status).toBe(401);
    const branch = (await (
      await api('/repos/acme/api/branches/main')
    ).json()) as { commit: { sha: string } };
    expect(branch.commit.sha).toBe(await gh.branchSha('acme/api', 'main'));
    expect((await api('/repos/acme/missing')).status).toBe(404);
    expect(await (await api('/user/orgs')).json()).toEqual([{ login: 'acme' }]);
  });

  it('serves /user/emails: the configured list, or []', async () => {
    expect(await (await api('/user/emails', 'gho_bob_token')).json()).toEqual([
      { email: 'bob@example.com', primary: true, verified: true },
    ]);
    expect(await (await api('/user/emails')).json()).toEqual([]);
    expect((await api('/user/emails', 'nope')).status).toBe(401);
  });

  it('serves file contents at a ref, 404 when missing, 401 for a bad token', async () => {
    await gh.commit('acme/api', 'main', { 'docs/a b.md': 'héllo\n' }, 'doc');
    const ok = await api('/repos/acme/api/contents/docs/a%20b.md?ref=main');
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      type: string;
      encoding: string;
      content: string;
      path: string;
    };
    expect(body).toMatchObject({
      type: 'file',
      encoding: 'base64',
      path: 'docs/a b.md',
    });
    expect(Buffer.from(body.content, 'base64').toString('utf8')).toBe(
      'héllo\n',
    );
    expect((await api('/repos/acme/api/contents/docs/a%20b.md')).status).toBe(
      200,
    );
    expect(
      (await api('/repos/acme/api/contents/nope.md?ref=main')).status,
    ).toBe(404);
    expect(
      (await api('/repos/acme/api/contents/docs/a%20b.md?ref=zzz')).status,
    ).toBe(404);
    expect((await api('/repos/acme/api/contents/docs?ref=main')).status).toBe(
      404,
    );
    expect(
      (await api('/repos/acme/api/contents/docs/a%20b.md', 'nope')).status,
    ).toBe(401);
  });

  it('runs the OAuth flow', async () => {
    gh.nextAuthorizeAs('bob');
    const auth = await fetch(
      `${gh.url}/login/oauth/authorize?client_id=cid&redirect_uri=${encodeURIComponent('http://app.test/cb')}&state=s1&scope=repo`,
      { redirect: 'manual' },
    );
    expect(auth.status).toBe(302);
    const loc = new URL(auth.headers.get('location')!);
    expect(loc.searchParams.get('state')).toBe('s1');
    const tok = await fetch(`${gh.url}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        client_id: 'cid',
        client_secret: 'csecret',
        code: loc.searchParams.get('code'),
      }),
    });
    expect(await tok.json()).toEqual({
      access_token: 'gho_bob_token',
      token_type: 'bearer',
      scope: 'repo,read:org,workflow',
    });
  });

  it('creates and updates pull requests', async () => {
    const res = await api('/repos/acme/api/pulls', TOKEN, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        title: 'T',
        head: 'feature',
        base: 'main',
        body: 'B',
        draft: true,
      }),
    });
    expect(res.status).toBe(201);
    const pr = (await res.json()) as {
      number: number;
      html_url: string;
      draft: boolean;
    };
    expect(pr.draft).toBe(true);
    await api(`/repos/acme/api/pulls/${pr.number}`, TOKEN, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ draft: false, title: 'T2' }),
    });
    expect(gh.pullRequests('acme/api')).toEqual([
      expect.objectContaining({
        title: 'T2',
        draft: false,
        head: 'feature',
        base: 'main',
        body: 'B',
      }),
    ]);
  });

  it('checks and revokes tokens through the applications API', async () => {
    const basic = `Basic ${Buffer.from('cid:csecret').toString('base64')}`;
    const check = (token: string) =>
      fetch(`${gh.apiUrl}/applications/cid/token`, {
        method: 'POST',
        headers: { authorization: basic, 'content-type': 'application/json' },
        body: JSON.stringify({ access_token: token }),
      });
    gh.addUser({ id: 3, login: 'carol', token: 'gho_carol' });
    expect((await check('gho_carol')).status).toBe(200);
    const del = await fetch(`${gh.apiUrl}/applications/cid/grant`, {
      method: 'DELETE',
      headers: { authorization: basic, 'content-type': 'application/json' },
      body: JSON.stringify({ access_token: 'gho_carol' }),
    });
    expect(del.status).toBe(204);
    expect((await check('gho_carol')).status).toBe(404);
    expect((await api('/user', 'gho_carol')).status).toBe(401);
  });

  it('revokeToken: REST, the applications API and git all answer 401 / revoked', async () => {
    const basic = `Basic ${Buffer.from('cid:csecret').toString('base64')}`;
    gh.addUser({ id: 4, login: 'dave', token: 'gho_dave' });
    await gh.addRepo({
      owner: 'acme',
      name: 'dave-repo',
      access: { dave: 'push' },
    });
    gh.revokeToken('gho_dave');
    expect((await api('/user', 'gho_dave')).status).toBe(401);
    expect((await api('/repos/acme/dave-repo', 'gho_dave')).status).toBe(401);
    const check = await fetch(`${gh.apiUrl}/applications/cid/token`, {
      method: 'POST',
      headers: { authorization: basic, 'content-type': 'application/json' },
      body: JSON.stringify({ access_token: 'gho_dave' }),
    });
    expect(check.status).toBe(404);
    const refs = await fetch(
      `${gh.url}/acme/dave-repo.git/info/refs?service=git-upload-pack`,
      {
        headers: {
          authorization: `Basic ${Buffer.from('x-access-token:gho_dave').toString('base64')}`,
        },
      },
    );
    expect(refs.status).toBe(401);
  });

  it('deleteRepo: the repo answers 404', async () => {
    await gh.addRepo({
      owner: 'acme',
      name: 'gone',
      access: { alice: 'push' },
    });
    expect((await api('/repos/acme/gone')).status).toBe(200);
    gh.deleteRepo('acme/gone');
    expect((await api('/repos/acme/gone')).status).toBe(404);
  });
});

describe('fake GitHub: POST /_gx/revoke-tokens', () => {
  it('revokes every token issued so far; a new OAuth sign-in gets a fresh one', async () => {
    const gh = await startFakeGitHub({
      clientId: 'cid',
      clientSecret: 'csecret',
    });
    try {
      gh.addUser({ id: 1, login: 'alice', token: 'gho_a' });
      gh.addUser({ id: 2, login: 'bob', token: 'gho_b' });
      const user = (token: string) =>
        fetch(`${gh.apiUrl}/user`, {
          headers: { authorization: `Bearer ${token}` },
        });
      expect((await user('gho_a')).status).toBe(200);

      const res = await fetch(`${gh.url}/_gx/revoke-tokens`, {
        method: 'POST',
      });
      expect(res.status).toBe(204);
      expect((await user('gho_a')).status).toBe(401);
      expect((await user('gho_b')).status).toBe(401);

      const auth = await fetch(
        `${gh.url}/login/oauth/authorize?client_id=cid&redirect_uri=${encodeURIComponent('http://app.test/cb')}`,
        { redirect: 'manual' },
      );
      const code = new URL(auth.headers.get('location')!).searchParams.get(
        'code',
      );
      const tok = (await (
        await fetch(`${gh.url}/login/oauth/access_token`, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            client_id: 'cid',
            client_secret: 'csecret',
            code,
          }),
        })
      ).json()) as { access_token: string };
      expect(tok.access_token).not.toBe('gho_a');
      expect((await user(tok.access_token)).status).toBe(200);
    } finally {
      await gh.close();
    }
  });
});

describe('fake GitHub: POST /_gx/fail-pushes and /_gx/push-commit', () => {
  it('fails the next `count` pushes with `status`, then pushes work', async () => {
    const gh = await startFakeGitHub({ clientId: 'cid', clientSecret: 'cs' });
    const work = mkdtempSync(join(tmpdir(), 'fake-github-fail-'));
    try {
      gh.addUser({ id: 1, login: 'alice', token: TOKEN });
      gh.addOrg({ login: 'acme' });
      await gh.addRepo({
        owner: 'acme',
        name: 'api',
        access: { alice: 'push' },
        files: { 'a.txt': 'A\n' },
      });
      const port = new URL(gh.url).port;
      const dir = join(work, 'clone');
      await git([
        'clone',
        '--quiet',
        `http://x-access-token:${TOKEN}@127.0.0.1:${port}/acme/api.git`,
        dir,
      ]);
      await git(['checkout', '--quiet', '-b', 'feature'], { cwd: dir });
      writeFileSync(join(dir, 'b.txt'), 'B\n');
      await git(['add', '-A'], { cwd: dir });
      await git(['commit', '--quiet', '-m', 'add b'], { cwd: dir });

      const post = (path: string, body: unknown) =>
        fetch(`${gh.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      expect(
        (await post('/_gx/fail-pushes', { count: 2, status: 418 })).status,
      ).toBe(400);
      expect(
        (await post('/_gx/fail-pushes', { count: 3, status: 502 })).status,
      ).toBe(204);

      for (let i = 0; i < 3; i++)
        await expect(
          git(['push', '--quiet', 'origin', 'feature'], { cwd: dir }),
        ).rejects.toThrow(/502/);
      // A fetch isn't a push: it still works.
      await git(['fetch', '--quiet', 'origin'], { cwd: dir });
      expect(await gh.branchSha('acme/api', 'feature')).toBeNull();
      await git(['push', '--quiet', 'origin', 'feature'], { cwd: dir });
      const local = (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
      expect(await gh.branchSha('acme/api', 'feature')).toBe(local);

      // The helper does the same, with 429.
      gh.failPushes(1, 429);
      await git(['commit', '--quiet', '--allow-empty', '-m', 'more'], {
        cwd: dir,
      });
      await expect(
        git(['push', '--quiet', 'origin', 'feature'], { cwd: dir }),
      ).rejects.toThrow(/429/);
      await git(['push', '--quiet', 'origin', 'feature'], { cwd: dir });
    } finally {
      await gh.close();
      rmSync(work, { recursive: true, force: true });
    }
  });

  it('push-commit adds a commit by someone-else to the branch; 404 for an unknown repo or branch', async () => {
    const gh = await startFakeGitHub({ clientId: 'cid', clientSecret: 'cs' });
    const work = mkdtempSync(join(tmpdir(), 'fake-github-push-commit-'));
    try {
      gh.addOrg({ login: 'acme' });
      await gh.addRepo({
        owner: 'acme',
        name: 'api',
        access: {},
        files: { 'a.txt': 'A\n' },
      });
      const before = await gh.commit(
        'acme/api',
        'gx/run_1',
        { 'b.txt': 'B\n' },
        'gx',
      );
      const post = (body: unknown) =>
        fetch(`${gh.url}/_gx/push-commit`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      expect((await post({ repo: 'acme/nope', branch: 'main' })).status).toBe(
        404,
      );
      expect((await post({ repo: 'acme/api', branch: 'gx/none' })).status).toBe(
        404,
      );

      const res = await post({
        repo: 'acme/api',
        branch: 'gx/run_1',
        message: 'manual edit',
      });
      expect(res.status).toBe(201);
      const { sha } = (await res.json()) as { sha: string };
      expect(await gh.branchSha('acme/api', 'gx/run_1')).toBe(sha);

      const dir = join(work, 'bare');
      await git([
        'clone',
        '--quiet',
        '--bare',
        join(gh.gitRoot, 'acme', 'api.git'),
        dir,
      ]);
      const show = (
        await git(['show', '-s', '--format=%an <%ae>|%cn <%ce>|%s|%P', sha], {
          cwd: dir,
        })
      ).trim();
      expect(show).toBe(
        'someone-else <someone-else@users.noreply.github.com>|someone-else <someone-else@users.noreply.github.com>|manual edit|' +
          before,
      );
      expect(await gh.readFile('acme/api', 'gx/run_1', 'b.txt')).toBe('B\n');
      expect(
        await gh.pushCommit({ repo: 'acme/api', branch: 'gx/run_1' }),
      ).toMatch(/^[0-9a-f]{40}$/);
    } finally {
      await gh.close();
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('fake GitHub: POST /_gx/delete-repo, /_gx/restore-repo, /_gx/remove-push-access', () => {
  it('a deleted repo answers 404 (git and API) until restored; without push access a push answers 403', async () => {
    const gh = await startFakeGitHub({ clientId: 'cid', clientSecret: 'cs' });
    const work = mkdtempSync(join(tmpdir(), 'fake-github-access-'));
    try {
      gh.addUser({ id: 1, login: 'alice', token: TOKEN });
      gh.addOrg({ login: 'acme' });
      await gh.addRepo({
        owner: 'acme',
        name: 'api',
        access: { alice: 'push' },
        files: { 'a.txt': 'A\n' },
      });
      const port = new URL(gh.url).port;
      const remote = `http://x-access-token:${TOKEN}@127.0.0.1:${port}/acme/api.git`;
      const post = (path: string, body: unknown) =>
        fetch(`${gh.url}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      const repoApi = () =>
        fetch(`${gh.apiUrl}/repos/acme/api`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        });

      expect((await post('/_gx/delete-repo', {})).status).toBe(400);
      expect((await post('/_gx/delete-repo', { fullName: 'acme/nope' })).status).toBe(404);
      expect((await post('/_gx/delete-repo', { fullName: 'acme/api' })).status).toBe(204);
      expect((await repoApi()).status).toBe(404);
      await expect(
        git(['clone', '--quiet', remote, join(work, 'gone')]),
      ).rejects.toThrow(/not found|404/i);

      expect((await post('/_gx/restore-repo', { fullName: 'acme/api' })).status).toBe(204);
      expect((await repoApi()).status).toBe(200);
      const dir = join(work, 'clone');
      await git(['clone', '--quiet', remote, dir]);

      expect(
        (await post('/_gx/remove-push-access', { fullName: 'acme/api' })).status,
      ).toBe(204);
      expect(((await (await repoApi()).json()) as { permissions: { push: boolean } }).permissions.push).toBe(false);
      await git(['checkout', '--quiet', '-b', 'feature'], { cwd: dir });
      await git(['commit', '--quiet', '--allow-empty', '-m', 'x'], { cwd: dir });
      await expect(
        git(['push', '--quiet', 'origin', 'feature'], { cwd: dir }),
      ).rejects.toThrow(/403/);
      // A fetch still works.
      await git(['fetch', '--quiet', 'origin'], { cwd: dir });

      expect(
        (await post('/_gx/remove-push-access', { fullName: 'acme/api', restore: true })).status,
      ).toBe(204);
      expect(((await (await repoApi()).json()) as { permissions: { push: boolean } }).permissions.push).toBe(true);
      await git(['push', '--quiet', 'origin', 'feature'], { cwd: dir });

      // The helpers do the same.
      gh.deleteRepo('acme/api');
      expect((await repoApi()).status).toBe(404);
      gh.restoreRepo('acme/api');
      gh.setPushAccess('acme/api', false);
      expect(((await (await repoApi()).json()) as { permissions: { push: boolean } }).permissions.push).toBe(false);
      gh.setPushAccess('acme/api', true);
      expect(await gh.branchSha('acme/api', 'feature')).not.toBeNull();
    } finally {
      await gh.close();
      rmSync(work, { recursive: true, force: true });
    }
  });
});

describe('fake GitHub: POST /_gx/fail-api', () => {
  it('answers every REST call with the 5xx until `untilMs` on its clock, git still works', async () => {
    let clock = 1_000_000;
    const gh = await startFakeGitHub({
      clientId: 'cid',
      clientSecret: 'cs',
      now: () => clock,
    });
    try {
      gh.addUser({ id: 1, login: 'alice', token: TOKEN });
      gh.addOrg({ login: 'acme' });
      await gh.addRepo({
        owner: 'acme',
        name: 'api',
        access: { alice: 'push' },
        files: { 'a.txt': 'A\n' },
      });
      const user = () =>
        fetch(`${gh.apiUrl}/user`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        });
      const post = (body: unknown) =>
        fetch(`${gh.url}/_gx/fail-api`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        });
      expect((await post({ status: 404, untilMs: clock + 10 })).status).toBe(400);
      expect((await post({ status: 503, untilMs: clock + 60_000 })).status).toBe(204);
      expect((await user()).status).toBe(503);
      const refs = await fetch(`${gh.url}/acme/api.git/info/refs?service=git-upload-pack`, {
        headers: { authorization: `Basic ${Buffer.from(`x:${TOKEN}`).toString('base64')}` },
      });
      expect(refs.status).toBe(200);

      clock += 60_000;
      expect((await user()).status).toBe(200);

      // The helper does the same; `untilMs: 0` ends it early.
      gh.failApi({ status: 502, untilMs: clock + 1 });
      expect((await user()).status).toBe(502);
      gh.failApi({ status: 502, untilMs: 0 });
      expect((await user()).status).toBe(200);
    } finally {
      await gh.close();
    }
  });
});

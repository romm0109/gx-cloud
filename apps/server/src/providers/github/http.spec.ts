import { GITHUB_SCOPES } from '@graph-execution-cloud/contracts';
import {
  startFakeGitHub,
  type FakeGitHub,
} from '@graph-execution-cloud/testing';
import { HttpGitHubClient } from './http.js';
import { GitHubTokenRevokedError } from './types.js';

describe('HttpGitHubClient against the fake GitHub', () => {
  let fake: FakeGitHub;
  let gh: HttpGitHubClient;

  beforeAll(async () => {
    fake = await startFakeGitHub({ clientId: 'cid', clientSecret: 'cs' });
    fake.addUser({
      id: 7,
      login: 'octo',
      token: 'gho_t',
      emails: [{ email: 'octo@example.com', primary: true, verified: true }],
    });
    fake.addOrg({ login: 'acme' });
    for (let i = 0; i < 3; i++)
      await fake.addRepo({
        owner: 'acme',
        name: `r${i}`,
        access: { octo: i === 0 ? 'push' : 'pull' },
      });
    gh = new HttpGitHubClient({
      GITHUB_API_URL: fake.apiUrl,
      GITHUB_WEB_URL: fake.webUrl,
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'cs',
      PUBLIC_API_URL: 'http://api.test',
    });
  });
  afterAll(() => fake.close());

  it('runs the OAuth flow', async () => {
    const url = new URL(gh.authorizeUrl('st'));
    expect(url.searchParams.get('redirect_uri')).toBe(
      'http://api.test/api/v1/github/callback',
    );
    expect(url.searchParams.get('scope')).toBe('repo read:org workflow');
    const res = await fetch(url, { redirect: 'manual' });
    const code = new URL(res.headers.get('location')!).searchParams.get(
      'code',
    )!;
    expect(await gh.exchangeCode(code)).toEqual({
      token: 'gho_t',
      scopes: ['repo', 'read:org', 'workflow'],
    });
    expect(await gh.getUser('gho_t')).toEqual({ id: 7, login: 'octo' });
  });

  it('signInAuthorizeUrl adds user:email; authorizeUrl is unchanged', async () => {
    const url = new URL(gh.signInAuthorizeUrl('st'));
    const scope = url.searchParams.get('scope')!;
    expect(scope).toBe('repo read:org workflow user:email');
    for (const s of GITHUB_SCOPES) expect(scope.split(' ')).toContain(s);
    expect(url.searchParams.get('state')).toBe('st');
    expect(url.searchParams.get('redirect_uri')).toBe(
      'http://api.test/api/v1/github/callback',
    );
    expect(new URL(gh.authorizeUrl('st')).searchParams.get('scope')).toBe(
      'repo read:org workflow',
    );
    const res = await fetch(url, { redirect: 'manual' });
    const code = new URL(res.headers.get('location')!).searchParams.get(
      'code',
    )!;
    expect((await gh.exchangeCode(code)).scopes).toContain('user:email');
  });

  it('listEmails returns the list, and [] on 403 or 404', async () => {
    expect(await gh.listEmails('gho_t')).toEqual([
      { email: 'octo@example.com', primary: true, verified: true },
    ]);
    for (const status of [403, 404]) {
      const stub = new HttpGitHubClient(
        {
          GITHUB_API_URL: fake.apiUrl,
          GITHUB_WEB_URL: fake.webUrl,
          GITHUB_CLIENT_ID: 'cid',
          GITHUB_CLIENT_SECRET: 'cs',
          PUBLIC_API_URL: 'http://api.test',
        },
      );
      const spy = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(new Response('{}', { status }));
      expect(await stub.listEmails('gho_t')).toEqual([]);
      spy.mockRestore();
    }
  });

  it('lists repos across pages, and reads repos and branches', async () => {
    const repos = await gh.listRepos('gho_t');
    expect(repos.map((r) => [r.fullName, r.canPush, r.ownerType])).toEqual([
      ['acme/r0', true, 'Organization'],
      ['acme/r1', false, 'Organization'],
      ['acme/r2', false, 'Organization'],
    ]);
    expect(await gh.getRepo('gho_t', 'acme/missing')).toBeNull();
    expect(await gh.getBranchSha('gho_t', 'acme/r0', 'main')).toBe(
      await fake.branchSha('acme/r0', 'main'),
    );
    expect(await gh.getBranchSha('gho_t', 'acme/r0', 'nope')).toBeNull();
    expect(gh.gitUrl('acme/r0')).toBe(`${fake.webUrl}/acme/r0.git`);
  });

  it('reads file content, null when missing, auth error on 401', async () => {
    await fake.commit('acme/r0', 'main', { 'docs/n é.md': 'héllo\n' }, 'doc');
    expect(
      await gh.getFileContent('gho_t', 'acme/r0', 'docs/n é.md', 'main'),
    ).toEqual({
      content: 'héllo\n',
    });
    expect(
      await gh.getFileContent('gho_t', 'acme/r0', 'nope.md', 'main'),
    ).toBeNull();
    expect(
      await gh.getFileContent('gho_t', 'acme/r0', 'docs', 'main'),
    ).toBeNull();
    await expect(
      gh.getFileContent('bad', 'acme/r0', 'docs/n é.md', 'main'),
    ).rejects.toBeInstanceOf(GitHubTokenRevokedError);
  });

  it('creates and updates pull requests', async () => {
    await fake.commit('acme/r0', 'gx/1', { 'x.txt': 'x' }, 'x');
    const pr = await gh.createPullRequest('gho_t', {
      fullName: 'acme/r0',
      head: 'gx/1',
      base: 'main',
      title: 'T',
      body: 'B',
      draft: true,
    });
    expect(pr.number).toBe(1);
    await gh.updatePullRequest('gho_t', {
      fullName: 'acme/r0',
      number: 1,
      draft: false,
    });
    expect(fake.pullRequests('acme/r0')[0]).toMatchObject({
      draft: false,
      title: 'T',
    });
  });

  it('checks and revokes tokens; a revoked token throws GitHubTokenRevokedError', async () => {
    fake.addUser({ id: 8, login: 'gone', token: 'gho_gone' });
    expect(await gh.checkToken('gho_gone')).toBe('valid');
    await gh.revokeGrant('gho_gone');
    expect(await gh.checkToken('gho_gone')).toBe('revoked');
    await expect(gh.getUser('gho_gone')).rejects.toBeInstanceOf(
      GitHubTokenRevokedError,
    );
  });

  it('maps an unreachable GitHub to 502 github_unavailable', async () => {
    const down = new HttpGitHubClient({
      GITHUB_API_URL: 'http://127.0.0.1:1',
      GITHUB_WEB_URL: 'http://127.0.0.1:1',
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'cs',
      PUBLIC_API_URL: 'http://api.test',
    });
    await expect(down.getUser('t')).rejects.toMatchObject({
      status: 502,
      code: 'github_unavailable',
      // A network error keeps status 0, for `publish_slice`'s retries.
      githubStatus: 0,
    });
  });

  it('marks a rate-limit 403 (retry-after, x-ratelimit-remaining: 0) as rateLimited, a plain 403 not', async () => {
    const client = new HttpGitHubClient({
      GITHUB_API_URL: 'http://gh.test',
      GITHUB_WEB_URL: 'http://gh.test',
      GITHUB_CLIENT_ID: 'cid',
      GITHUB_CLIENT_SECRET: 'cs',
      PUBLIC_API_URL: 'http://api.test',
    });
    const answer = (headers: Record<string, string>) =>
      vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 403, headers })));
    try {
      answer({ 'retry-after': '60' });
      await expect(client.getUser('t')).rejects.toMatchObject({ githubStatus: 403, rateLimited: true });
      answer({ 'x-ratelimit-remaining': '0' });
      await expect(client.getUser('t')).rejects.toMatchObject({ githubStatus: 403, rateLimited: true });
      answer({});
      await expect(client.getUser('t')).rejects.toMatchObject({ githubStatus: 403, rateLimited: false });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

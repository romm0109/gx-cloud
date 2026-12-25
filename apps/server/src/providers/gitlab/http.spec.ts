import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { packGitToken, unpackGitToken } from '../../lib/git-token.js';
import { GitHubUnavailableError } from '../github/http.js';
import { GitHubTokenRevokedError } from '../github/types.js';
import { HttpGitLabClient } from './http.js';

/** Answers `METHOD /path` (query left out); 404 for the rest. */
type Handler = (
  body: Record<string, unknown>,
  url: URL,
) => { status?: number; body?: unknown; headers?: Record<string, string> };
let routes: Record<string, Handler>;
let calls: { route: string; body: Record<string, unknown>; auth?: string }[];
let server: Server;
let gl: HttpGitLabClient;

const token = packGitToken({ access: 'acc', refresh: 'ref', expiresAt: 0 });
const REPO = 'team/tools/api';
const P = '/api/v4/projects/team%2Ftools%2Fapi';
const raw = {
  id: 5,
  path_with_namespace: REPO,
  visibility: 'internal',
  default_branch: 'main',
  namespace: { full_path: 'team/tools', kind: 'group' },
};

beforeAll(async () => {
  server = createServer((req, res) => {
    let text = '';
    req.on('data', (c) => (text += c));
    req.on('end', () => {
      const url = new URL(req.url!, 'http://gitlab');
      const route = `${req.method} ${url.pathname}`;
      const body = text ? JSON.parse(text) : {};
      calls.push({ route, body, auth: req.headers.authorization });
      const a = routes[route]?.(body, url) ?? { status: 404, body: {} };
      res
        .writeHead(a.status ?? 200, a.headers)
        .end(JSON.stringify(a.body ?? {}));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  gl = new HttpGitLabClient({
    GITLAB_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/`,
    GITLAB_CLIENT_ID: 'cid',
    GITLAB_CLIENT_SECRET: 'cs',
    PUBLIC_API_URL: 'https://gx.test',
  });
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  routes = {};
  calls = [];
});

describe('sign-in', () => {
  it('asks for the api scope and comes back to the same callback as GitHub', () => {
    const url = new URL(gl.authorizeUrl('st'));
    expect(url.pathname).toBe('/oauth/authorize');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: 'cid',
      redirect_uri: 'https://gx.test/api/v1/github/callback',
      response_type: 'code',
      scope: 'api',
      state: 'st',
    });
  });

  it('keeps the refresh token with the access token, and uses only the access token for calls', async () => {
    routes['POST /oauth/token'] = () => ({
      body: { access_token: 'a1', refresh_token: 'r1', expires_in: 7200 },
    });
    routes['GET /api/v4/user'] = () => ({
      body: {
        id: 1,
        username: 'dana',
        email: 'dana@example.com',
        confirmed_at: '2026-01-01',
      },
    });
    const { token: t } = await gl.exchangeCode('code');
    expect(unpackGitToken(t)).toMatchObject({ access: 'a1', refresh: 'r1' });
    expect(await gl.getUser(t)).toEqual({ id: 1, login: 'dana' });
    expect(calls.at(-1)!.auth).toBe('Bearer a1');
    expect(await gl.listEmails(t)).toEqual([
      { email: 'dana@example.com', primary: true, verified: true },
    ]);
  });

  it('refreshes: a refused refresh token is a revoked connection, a wrong client secret is not', async () => {
    routes['POST /oauth/token'] = (b) =>
      b.refresh_token === 'ref'
        ? { body: { access_token: 'a2', refresh_token: 'r2', expires_in: 60 } }
        : { status: 400, body: { error: 'invalid_grant' } };
    expect(unpackGitToken(await gl.refreshToken(token))).toMatchObject({
      access: 'a2',
      refresh: 'r2',
    });
    await expect(
      gl.refreshToken(
        packGitToken({ access: 'x', refresh: 'old', expiresAt: 0 }),
      ),
    ).rejects.toThrow(GitHubTokenRevokedError);
    routes['POST /oauth/token'] = () => ({
      status: 401,
      body: { error: 'invalid_client' },
    });
    await expect(gl.refreshToken(token)).rejects.toThrow(
      GitHubUnavailableError,
    );
  });
});

describe('projects', () => {
  it('lists every page, with nested groups in the name', async () => {
    routes['GET /api/v4/projects'] = (_b, url) =>
      url.searchParams.get('page') === '1'
        ? { body: [raw], headers: { 'x-next-page': '2' } }
        : {
            body: [
              {
                ...raw,
                id: 6,
                path_with_namespace: 'me/x',
                default_branch: null,
                namespace: { full_path: 'me', kind: 'user' },
              },
            ],
            headers: { 'x-next-page': '' },
          };
    expect(await gl.listRepos(token)).toEqual([
      {
        id: 5,
        fullName: REPO,
        private: true,
        defaultBranch: 'main',
        ownerLogin: 'team/tools',
        ownerType: 'Organization',
        canPush: true,
      },
      expect.objectContaining({
        fullName: 'me/x',
        defaultBranch: 'main',
        ownerType: 'User',
      }),
    ]);
  });

  it('reads access that comes from a parent group', async () => {
    routes[`GET ${P}`] = () => ({
      body: {
        ...raw,
        permissions: { project_access: null, group_access: null },
      },
    });
    routes['GET /api/v4/user'] = () => ({ body: { id: 1, username: 'dana' } });
    expect((await gl.getRepo(token, REPO))!.canPush).toBe(false);
    routes[`GET ${P}/members/all/1`] = () => ({ body: { access_level: 30 } });
    expect((await gl.getRepo(token, REPO))!.canPush).toBe(true);
    expect(await gl.getRepo(token, 'no/such')).toBeNull();
  });

  it('reads a file and a branch whose names have slashes', async () => {
    routes[`GET ${P}/repository/files/.gx%2Fsetup.json`] = () => ({
      body: { content: Buffer.from('שלום').toString('base64') },
    });
    routes[`GET ${P}/repository/branches/gx%2Frun`] = () => ({
      body: { commit: { id: 'abc' } },
    });
    expect(
      await gl.getFileContent(token, REPO, '.gx/setup.json', 'main'),
    ).toEqual({ content: 'שלום' });
    expect(await gl.getBranchSha(token, REPO, 'gx/run')).toBe('abc');
    expect(await gl.getBranchSha(token, REPO, 'gone')).toBeNull();
  });
});

describe('merge requests', () => {
  const mr = {
    iid: 3,
    web_url: 'http://gitlab/mr/3',
    title: 'Draft: Add export',
    state: 'opened',
    source_branch: 'gx/run',
    description: null,
  };

  it('opens one, a draft by its title', async () => {
    routes[`POST ${P}/merge_requests`] = () => ({ status: 201, body: mr });
    const input = {
      fullName: REPO,
      head: 'gx/run',
      base: 'main',
      title: 'Add export',
      body: 'text',
      draft: true,
    };
    expect(await gl.createPullRequest(token, input)).toEqual({
      number: 3,
      url: 'http://gitlab/mr/3',
    });
    expect(calls[0]!.body).toEqual({
      source_branch: 'gx/run',
      target_branch: 'main',
      title: 'Draft: Add export',
      description: 'text',
    });
  });

  it('marks it ready without a new title, and leaves the title alone otherwise', async () => {
    routes[`GET ${P}/merge_requests/3`] = () => ({ body: mr });
    routes[`PUT ${P}/merge_requests/3`] = () => ({ body: mr });
    await gl.updatePullRequest(token, {
      fullName: REPO,
      number: 3,
      draft: false,
    });
    expect(calls.at(-1)!.body).toEqual({ title: 'Add export' });
    await gl.updatePullRequest(token, {
      fullName: REPO,
      number: 3,
      body: 'new',
    });
    expect(calls.at(-1)!.body).toEqual({ description: 'new' });
  });

  it('reads its state', async () => {
    routes[`GET ${P}/merge_requests/3`] = () => ({
      body: { ...mr, state: 'merged' },
    });
    expect(
      await gl.getPullRequest(token, { fullName: REPO, number: 3 }),
    ).toEqual({ state: 'merged', head: 'gx/run', body: '' });
    expect(
      await gl.getPullRequestBody(token, { fullName: REPO, number: 4 }),
    ).toBeNull();
  });
});

it('tells a revoked token from a server that fails', async () => {
  routes['GET /api/v4/user'] = () => ({ status: 401 });
  expect(await gl.checkToken(token)).toBe('revoked');
  routes['GET /api/v4/user'] = () => ({ status: 503 });
  await expect(gl.checkToken(token)).rejects.toMatchObject({
    githubStatus: 503,
  });
});

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { git, gitEnv, tryGit } from '../git.js';

export type RepoAccess = 'push' | 'pull';

export interface FakeGitHubUser {
  id: number;
  login: string;
  token: string;
  /** Answers `GET /user/emails`; `[]` when not set. */
  emails?: { email: string; primary: boolean; verified: boolean }[];
}

export interface FakePullRequest {
  number: number;
  title: string;
  body: string;
  head: string;
  base: string;
  draft: boolean;
  htmlUrl: string;
  createdBy: string;
  /** GraphQL node id. */
  nodeId: string;
  /** `open` until a test closes or merges it (`setPullRequestState`). */
  state: 'open' | 'closed';
  merged: boolean;
}

export interface AddRepoInput {
  owner: string;
  name: string;
  id?: number;
  private?: boolean;
  defaultBranch?: string;
  access: Record<string, RepoAccess>;
  files?: Record<string, string>;
}

export interface FakeGitHub {
  /** `http://127.0.0.1:<port>`: OAuth pages and git over HTTP. */
  url: string;
  /** `${url}/api`: the REST API. */
  apiUrl: string;
  /** Same as `url`. */
  webUrl: string;
  /** Folder holding the bare repos (`<owner>/<name>.git`). */
  gitRoot: string;
  clientId: string;
  clientSecret: string;
  addUser(user: FakeGitHubUser): void;
  addOrg(org: { login: string; members?: string[] }): void;
  addRepo(input: AddRepoInput): Promise<{ id: number; fullName: string }>;
  commit(
    fullName: string,
    branch: string,
    files: Record<string, string>,
    message: string,
  ): Promise<string>;
  branchSha(fullName: string, branch: string): Promise<string | null>;
  readFile(
    fullName: string,
    branch: string,
    path: string,
  ): Promise<string | null>;
  listFiles(fullName: string, branch: string): Promise<string[]>;
  pullRequests(fullName: string): FakePullRequest[];
  /** Closes or merges a PR, as the user would on GitHub. */
  setPullRequestState(
    fullName: string,
    number: number,
    state: 'open' | 'closed' | 'merged',
  ): void;
  setAccess(fullName: string, login: string, access: RepoAccess | 'none'): void;
  /** After this, every call with `token` answers 401 (REST and git) and `checkToken` reports it revoked. */
  revokeToken(token: string): void;
  /**
   * The next `count` pushes (one `git push` each, any repo) answer `status` (429 or 5xx), as
   * GitHub having trouble would. Same as `POST /_gx/fail-pushes`.
   */
  failPushes(count: number, status: number): void;
  /**
   * Until `untilMs` (epoch ms on the fake's `now`), every REST API call answers `status` (a 5xx),
   * as GitHub being down would; `untilMs: 0` ends it. Same as `POST /_gx/fail-api`.
   */
  failApi(input: { status: number; untilMs: number }): void;
  /**
   * `true`: every PR creation (`POST /repos/{owner}/{repo}/pulls`) from now on is held with no
   * answer (the caller's request stays open, as on a hung connection) until
   * `holdPullRequests(false)`, which answers the held ones. Same as `POST /_gx/hold-pulls`.
   */
  holdPullRequests(hold: boolean): void;
  /** How many PR creations `holdPullRequests` is holding right now. */
  heldPullRequests(): number;
  /**
   * Adds a commit by `someone-else` (never gx Cloud) to the branch, as another person pushing
   * would. Returns its sha, or null for an unknown repo or branch. Same as `POST /_gx/push-commit`.
   */
  pushCommit(input: {
    repo: string;
    branch: string;
    message?: string;
  }): Promise<string | null>;
  /** Deletes the repo: git and the API answer 404 until `restoreRepo`. Same as `POST /_gx/delete-repo`. */
  deleteRepo(fullName: string): void;
  /** Brings a deleted repo back, as it was. Same as `POST /_gx/restore-repo`. */
  restoreRepo(fullName: string): void;
  /**
   * `allowed: false`: every push to the repo answers 403 and the API reports `permissions.push:
   * false`, whoever's access; `true` gives it back. Same as `POST /_gx/remove-push-access`.
   */
  setPushAccess(fullName: string, allowed: boolean): void;
  nextAuthorizeAs(login: string): void;
  /** Tokens issued through OAuth, by login. */
  issuedTokens(): Record<string, string>;
  close(): Promise<void>;
}

interface RepoState {
  id: number;
  owner: string;
  name: string;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  access: Map<string, RepoAccess>;
  pulls: FakePullRequest[];
}

interface UserState extends FakeGitHubUser {
  tokens: Set<string>;
}

class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readParams(
  req: IncomingMessage,
): Promise<Record<string, unknown>> {
  const raw = (await readBody(req)).toString('utf8');
  if (!raw) return {};
  const type = req.headers['content-type'] ?? '';
  if (type.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(raw));
  }
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return Object.fromEntries(new URLSearchParams(raw));
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    ...headers,
  });
  res.end(body === undefined ? '' : JSON.stringify(body));
}

function basicAuth(
  req: IncomingMessage,
): { user: string; pass: string } | null {
  const h = req.headers.authorization;
  if (!h || !h.toLowerCase().startsWith('basic ')) return null;
  const decoded = Buffer.from(h.slice(6).trim(), 'base64').toString('utf8');
  const i = decoded.indexOf(':');
  if (i < 0) return null;
  return { user: decoded.slice(0, i), pass: decoded.slice(i + 1) };
}

function bearer(req: IncomingMessage): string | null {
  const h = req.headers.authorization;
  if (!h) return null;
  const m = /^(?:bearer|token)\s+(.+)$/i.exec(h.trim());
  return m ? m[1]!.trim() : null;
}

export async function startFakeGitHub(opts: {
  clientId: string;
  clientSecret: string;
  port?: number;
  /** The fake's clock in epoch ms (for `failApi`'s `untilMs`), `Date.now` by default. */
  now?: () => number;
}): Promise<FakeGitHub> {
  const { clientId, clientSecret } = opts;
  const now = opts.now ?? Date.now;
  const gitRoot = mkdtempSync(join(tmpdir(), 'fake-github-'));
  const users = new Map<string, UserState>();
  const tokenOwner = new Map<string, string>();
  const revoked = new Set<string>();
  const orgs = new Map<string, { login: string; members?: string[] }>();
  const repos = new Map<string, RepoState>();
  const codes = new Map<string, string>();
  const codeScopes = new Map<string, string>();
  const issued: Record<string, string> = {};
  let nextLogin: string | null = null;
  /** `deleteRepo` / `setPushAccess(…, false)`: repos (lowercase full names) gone, or that nobody can push to. */
  const deleted = new Set<string>();
  const noPush = new Set<string>();
  /** `failPushes`: how many pushes are left to fail, and with what. */
  let failingPushes = { count: 0, status: 502 };
  /** `failApi`: the status every REST call answers until `untilMs`. */
  let failingApi = { status: 503, untilMs: 0 };
  /** `holdPullRequests`: whether PR creations are held, and the held calls' release callbacks. */
  let holdingPulls = false;
  const heldPulls = new Set<() => void>();
  let nextRepoId = 100_001;
  let baseUrl = '';

  const key = (fullName: string) => fullName.toLowerCase();
  const bareDir = (r: { owner: string; name: string }) =>
    join(gitRoot, r.owner, `${r.name}.git`);

  function repoOrThrow(fullName: string): RepoState {
    const r = repos.get(key(fullName));
    if (!r) throw new Error(`fake GitHub: unknown repo ${fullName}`);
    return r;
  }

  function userForToken(token: string | null): UserState | null {
    if (!token || revoked.has(token)) return null;
    const login = tokenOwner.get(token);
    return login ? (users.get(login) ?? null) : null;
  }

  function canSee(r: RepoState, login: string): boolean {
    if (deleted.has(key(r.fullName))) return false;
    return r.access.has(login) || !r.private;
  }

  function canPush(r: RepoState, login: string): boolean {
    return r.access.get(login) === 'push' && !noPush.has(key(r.fullName));
  }

  function ownerType(owner: string): 'User' | 'Organization' {
    return orgs.has(owner) ? 'Organization' : 'User';
  }

  function repoJson(r: RepoState, login: string) {
    const access = r.access.get(login);
    return {
      id: r.id,
      name: r.name,
      full_name: r.fullName,
      private: r.private,
      default_branch: r.defaultBranch,
      html_url: `${baseUrl}/${r.fullName}`,
      clone_url: `${baseUrl}/${r.fullName}.git`,
      owner: { login: r.owner, type: ownerType(r.owner) },
      permissions: {
        admin: r.owner === login,
        push: access === 'push' && !noPush.has(key(r.fullName)),
        pull: true,
      },
    };
  }

  // ── git helpers ──────────────────────────────────────────────

  async function branchSha(
    fullName: string,
    branch: string,
  ): Promise<string | null> {
    const r = repoOrThrow(fullName);
    const out = await tryGit([
      '--git-dir',
      bareDir(r),
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ]);
    return out ? out.trim() : null;
  }

  async function commitFiles(
    r: RepoState,
    branch: string,
    files: Record<string, string>,
    message: string,
    author?: { name: string; email: string },
  ): Promise<string> {
    const work = mkdtempSync(join(tmpdir(), 'fake-github-work-'));
    try {
      const exists = await tryGit([
        '--git-dir',
        bareDir(r),
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${branch}`,
      ]);
      const hasAny = await tryGit([
        '--git-dir',
        bareDir(r),
        'rev-parse',
        '--verify',
        '--quiet',
        `refs/heads/${r.defaultBranch}`,
      ]);
      if (hasAny) {
        await git(['clone', '--quiet', bareDir(r), work]);
        if (exists) await git(['checkout', '--quiet', branch], { cwd: work });
        else await git(['checkout', '--quiet', '-b', branch], { cwd: work });
      } else {
        await git(['init', '--quiet', '-b', branch, work]);
        await git(['remote', 'add', 'origin', bareDir(r)], { cwd: work });
      }
      for (const [path, content] of Object.entries(files)) {
        const full = join(work, path);
        mkdirSync(dirname(full), { recursive: true });
        writeFileSync(full, content);
      }
      await git(['add', '-A'], { cwd: work });
      await git(['commit', '--quiet', '--allow-empty', '-m', message], {
        cwd: work,
        ...(author
          ? {
              env: {
                GIT_AUTHOR_NAME: author.name,
                GIT_AUTHOR_EMAIL: author.email,
                GIT_COMMITTER_NAME: author.name,
                GIT_COMMITTER_EMAIL: author.email,
              },
            }
          : {}),
      });
      await git(['push', '--quiet', 'origin', `HEAD:refs/heads/${branch}`], {
        cwd: work,
      });
      return (await git(['rev-parse', 'HEAD'], { cwd: work })).trim();
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  }

  const SOMEONE_ELSE = {
    name: 'someone-else',
    email: 'someone-else@users.noreply.github.com',
  };

  async function pushCommit(input: {
    repo: string;
    branch: string;
    message?: string;
  }): Promise<string | null> {
    const r = repos.get(key(input.repo));
    if (!r) return null;
    const exists = await tryGit([
      '--git-dir',
      bareDir(r),
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${input.branch}`,
    ]);
    if (!exists) return null;
    return commitFiles(
      r,
      input.branch,
      {
        [`.someone-else/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`]:
          '',
      },
      input.message ?? 'Someone else’s commit',
      SOMEONE_ELSE,
    );
  }

  function deleteRepo(fullName: string): void {
    deleted.add(key(repoOrThrow(fullName).fullName));
  }

  function restoreRepo(fullName: string): void {
    deleted.delete(key(repoOrThrow(fullName).fullName));
  }

  function setPushAccess(fullName: string, allowed: boolean): void {
    const k = key(repoOrThrow(fullName).fullName);
    if (allowed) noPush.delete(k);
    else noPush.add(k);
  }

  /** The `fullName` of a `/_gx/*` body: a known repo, else 400/404. */
  function knownRepo(p: Record<string, unknown>): string {
    if (typeof p.fullName !== 'string' || !p.fullName)
      throw new HttpError(400, 'fullName is required');
    if (!repos.has(key(p.fullName))) throw new HttpError(404, 'Unknown repo');
    return p.fullName;
  }

  function failPushes(count: number, status: number): void {
    if (!Number.isInteger(count) || count < 0)
      throw new HttpError(400, 'count must be a whole number, 0 or more');
    if (!(
      status === 429 ||
      (Number.isInteger(status) && status >= 500 && status <= 599)
    ))
      throw new HttpError(400, 'status must be 429 or 500–599');
    failingPushes = { count, status };
  }

  function failApi(input: { status: number; untilMs: number }): void {
    const { status, untilMs } = input;
    if (!(Number.isInteger(status) && status >= 500 && status <= 599))
      throw new HttpError(400, 'status must be 500–599');
    if (!Number.isFinite(untilMs) || untilMs < 0)
      throw new HttpError(400, 'untilMs must be an epoch time in ms, or 0');
    failingApi = { status, untilMs };
  }

  function holdPullRequests(hold: boolean): void {
    holdingPulls = hold;
    if (hold) return;
    const held = [...heldPulls];
    heldPulls.clear();
    for (const release of held) release();
  }

  // ── git over HTTP ────────────────────────────────────────────

  function serveGit(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    owner: string,
    name: string,
  ): void {
    const r = repos.get(key(`${owner}/${name}`));
    const service =
      url.searchParams.get('service') ??
      (url.pathname.endsWith('/git-receive-pack') ? 'git-receive-pack' : null);
    const isPush = service === 'git-receive-pack';
    const creds = basicAuth(req);
    const user = creds ? userForToken(creds.pass) : null;
    if (!user) {
      throw new HttpError(401, 'Authentication required', {
        'www-authenticate': 'Basic realm="GitHub"',
      });
    }
    if (!r || !canSee(r, user.login))
      throw new HttpError(404, 'Repository not found');
    if (isPush && !canPush(r, user.login)) {
      throw new HttpError(
        403,
        `Permission to ${r.fullName}.git denied to ${user.login}.`,
      );
    }
    // `failPushes`: one `info/refs?service=git-receive-pack` per `git push`.
    if (
      isPush &&
      req.method === 'GET' &&
      url.pathname.endsWith('/info/refs') &&
      failingPushes.count > 0
    ) {
      failingPushes.count--;
      throw new HttpError(failingPushes.status, 'Fake failure');
    }

    const pathInfo = `/${r.owner}/${r.name}.git${url.pathname.slice(`/${owner}/${name}.git`.length)}`;
    const env = gitEnv({
      GIT_PROJECT_ROOT: gitRoot,
      GIT_HTTP_EXPORT_ALL: '1',
      PATH_INFO: pathInfo,
      REQUEST_METHOD: req.method ?? 'GET',
      QUERY_STRING: url.search.replace(/^\?/, ''),
      CONTENT_TYPE: req.headers['content-type'] ?? '',
      REMOTE_ADDR: req.socket.remoteAddress ?? '127.0.0.1',
      REMOTE_USER: user.login,
    });
    if (req.headers['content-length'])
      env.CONTENT_LENGTH = String(req.headers['content-length']);
    if (req.headers['content-encoding'])
      env.HTTP_CONTENT_ENCODING = String(req.headers['content-encoding']);
    if (req.headers['git-protocol'])
      env.HTTP_GIT_PROTOCOL = String(req.headers['git-protocol']);

    const child = spawn('git', ['http-backend'], { env });
    req.pipe(child.stdin);
    child.stdin.on('error', () => {});

    let headerBuf = Buffer.alloc(0);
    let headersSent = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (headersSent) {
        res.write(chunk);
        return;
      }
      headerBuf = Buffer.concat([headerBuf, chunk]);
      let sep = headerBuf.indexOf('\r\n\r\n');
      let sepLen = 4;
      if (sep < 0) {
        sep = headerBuf.indexOf('\n\n');
        sepLen = 2;
      }
      if (sep < 0) return;
      const head = headerBuf.subarray(0, sep).toString('utf8');
      const rest = headerBuf.subarray(sep + sepLen);
      let status = 200;
      const headers: Record<string, string> = {};
      for (const line of head.split(/\r?\n/)) {
        const i = line.indexOf(':');
        if (i < 0) continue;
        const k = line.slice(0, i).trim();
        const v = line.slice(i + 1).trim();
        if (k.toLowerCase() === 'status') status = parseInt(v, 10) || 200;
        else headers[k] = v;
      }
      res.writeHead(status, headers);
      headersSent = true;
      if (rest.length) res.write(rest);
    });
    let stderr = '';
    child.stderr.on('data', (c: Buffer) => (stderr += c.toString()));
    child.on('close', (code) => {
      if (!headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end(`git http-backend failed (${code}): ${stderr}`);
        return;
      }
      res.end();
    });
  }

  // ── REST API ────────────────────────────────────────────────

  function requireUser(req: IncomingMessage): UserState {
    const user = userForToken(bearer(req));
    if (!user) throw new HttpError(401, 'Bad credentials');
    return user;
  }

  function requireClient(req: IncomingMessage, id: string): void {
    const creds = basicAuth(req);
    if (
      id !== clientId ||
      !creds ||
      creds.user !== clientId ||
      creds.pass !== clientSecret
    ) {
      throw new HttpError(404, 'Not Found');
    }
  }

  async function handleApi(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    path: string,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    let m: RegExpExecArray | null;

    if (method === 'GET' && path === '/user') {
      const u = requireUser(req);
      return sendJson(res, 200, { id: u.id, login: u.login, type: 'User' });
    }

    if (method === 'GET' && path === '/user/emails') {
      const u = requireUser(req);
      return sendJson(res, 200, u.emails ?? []);
    }

    if (method === 'GET' && path === '/user/repos') {
      const u = requireUser(req);
      const perPage = Math.min(
        100,
        Math.max(1, Number(url.searchParams.get('per_page') ?? 30) || 30),
      );
      const page = Math.max(1, Number(url.searchParams.get('page') ?? 1) || 1);
      const visible = [...repos.values()]
        .filter((r) => r.access.has(u.login) && !deleted.has(key(r.fullName)))
        .sort((a, b) => a.id - b.id);
      const lastPage = Math.max(1, Math.ceil(visible.length / perPage));
      const items = visible
        .slice((page - 1) * perPage, page * perPage)
        .map((r) => repoJson(r, u.login));
      const link = (p: number, rel: string) =>
        `<${baseUrl}/api/user/repos?per_page=${perPage}&page=${p}>; rel="${rel}"`;
      const links: string[] = [];
      if (page < lastPage)
        links.push(link(page + 1, 'next'), link(lastPage, 'last'));
      if (page > 1) links.push(link(1, 'first'), link(page - 1, 'prev'));
      return sendJson(
        res,
        200,
        items,
        links.length ? { link: links.join(', ') } : {},
      );
    }

    if (method === 'GET' && path === '/user/orgs') {
      const u = requireUser(req);
      const list = [...orgs.values()]
        .filter((o) => !o.members || o.members.includes(u.login))
        .map((o) => ({ login: o.login }));
      return sendJson(res, 200, list);
    }

    if (
      (m = /^\/applications\/([^/]+)\/token$/.exec(path)) &&
      method === 'POST'
    ) {
      requireClient(req, decodeURIComponent(m[1]!));
      const body = await readParams(req);
      const token = String(body.access_token ?? '');
      const u = userForToken(token);
      if (!u) throw new HttpError(404, 'Not Found');
      return sendJson(res, 200, {
        token,
        scopes: ['repo', 'read:org', 'workflow'],
        user: { id: u.id, login: u.login },
      });
    }

    if (
      (m = /^\/applications\/([^/]+)\/grant$/.exec(path)) &&
      method === 'DELETE'
    ) {
      requireClient(req, decodeURIComponent(m[1]!));
      const body = await readParams(req);
      const token = String(body.access_token ?? '');
      if (token) revoked.add(token);
      res.writeHead(204);
      return void res.end();
    }

    if (method === 'POST' && path === '/graphql') {
      const u = requireUser(req);
      const body = await readParams(req);
      const query = String(body.query ?? '');
      const id = String(
        (body.variables as { id?: unknown } | undefined)?.id ?? '',
      );
      const mutation =
        /markPullRequestReadyForReview|convertPullRequestToDraft/.exec(
          query,
        )?.[0];
      const repo = [...repos.values()].find((x) =>
        x.pulls.some((p) => p.nodeId === id),
      );
      const pr = repo?.pulls.find((p) => p.nodeId === id);
      if (!mutation || !repo || !pr)
        return sendJson(res, 200, {
          errors: [{ message: 'Could not resolve to a node' }],
        });
      if (!canPush(repo, u.login))
        return sendJson(res, 200, {
          errors: [{ message: 'Resource not accessible' }],
        });
      pr.draft = mutation === 'convertPullRequestToDraft';
      return sendJson(res, 200, {
        data: { [mutation]: { pullRequest: { isDraft: pr.draft } } },
      });
    }

    if ((m = /^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path))) {
      const u = requireUser(req);
      const r = repos.get(
        key(`${decodeURIComponent(m[1]!)}/${decodeURIComponent(m[2]!)}`),
      );
      if (!r || !canSee(r, u.login)) throw new HttpError(404, 'Not Found');
      const sub = m[3] ?? '';

      if (method === 'GET' && sub === '')
        return sendJson(res, 200, repoJson(r, u.login));

      let b: RegExpExecArray | null;
      if (method === 'GET' && (b = /^\/branches\/(.+)$/.exec(sub))) {
        const name = decodeURIComponent(b[1]!);
        const sha = await branchSha(r.fullName, name);
        if (!sha) throw new HttpError(404, 'Branch not found');
        return sendJson(res, 200, { name, commit: { sha } });
      }

      if (method === 'GET' && (b = /^\/contents\/(.+)$/.exec(sub))) {
        const filePath = b[1]!
          .split('/')
          .map((seg) => decodeURIComponent(seg))
          .join('/');
        const ref =
          new URL(req.url ?? '/', 'http://x').searchParams.get('ref') ||
          r.defaultBranch;
        const dir = bareDir(r);
        const commit = (await branchSha(r.fullName, ref)) ?? ref;
        const spec = `${commit}:${filePath}`;
        const type = await tryGit(['--git-dir', dir, 'cat-file', '-t', spec]);
        if (!type || type.trim() !== 'blob')
          throw new HttpError(404, 'Not Found');
        const sha = (
          await tryGit(['--git-dir', dir, 'rev-parse', spec])
        )?.trim();
        const content = await tryGit(['--git-dir', dir, 'show', spec]);
        if (!sha || content === null || content === undefined)
          throw new HttpError(404, 'Not Found');
        return sendJson(res, 200, {
          type: 'file',
          name: filePath.split('/').pop(),
          path: filePath,
          encoding: 'base64',
          content: Buffer.from(content, 'utf8').toString('base64'),
          sha,
        });
      }

      if (method === 'POST' && sub === '/pulls') {
        if (!canPush(r, u.login))
          throw new HttpError(403, 'Resource not accessible');
        const body = await readParams(req);
        const head = String(body.head ?? '');
        const base = String(body.base ?? r.defaultBranch);
        if (
          !head ||
          !(await branchSha(r.fullName, head.replace(/^[^:]+:/, '')))
        ) {
          throw new HttpError(422, 'Validation Failed: head branch not found');
        }
        const number = r.pulls.length + 1;
        const pr: FakePullRequest = {
          number,
          title: String(body.title ?? ''),
          body: String(body.body ?? ''),
          head,
          base,
          draft: Boolean(body.draft),
          htmlUrl: `${baseUrl}/${r.fullName}/pull/${number}`,
          createdBy: u.login,
          nodeId: `PR_${r.id}_${number}`,
          state: 'open',
          merged: false,
        };
        r.pulls.push(pr);
        return sendJson(res, 201, {
          number,
          html_url: pr.htmlUrl,
          draft: pr.draft,
          state: 'open',
        });
      }

      if (method === 'GET' && (b = /^\/pulls\/(\d+)$/.exec(sub))) {
        const pr = r.pulls.find((p) => p.number === Number(b![1]));
        if (!pr) throw new HttpError(404, 'Not Found');
        return sendJson(res, 200, {
          number: pr.number,
          html_url: pr.htmlUrl,
          draft: pr.draft,
          state: pr.state,
          merged: pr.merged,
          node_id: pr.nodeId,
          head: { ref: pr.head },
          base: { ref: pr.base },
          title: pr.title,
          body: pr.body,
        });
      }

      if (method === 'PATCH' && (b = /^\/pulls\/(\d+)$/.exec(sub))) {
        if (!canPush(r, u.login))
          throw new HttpError(403, 'Resource not accessible');
        const pr = r.pulls.find((p) => p.number === Number(b![1]));
        if (!pr) throw new HttpError(404, 'Not Found');
        const body = await readParams(req);
        if (typeof body.title === 'string') pr.title = body.title;
        if (typeof body.body === 'string') pr.body = body.body;
        if (typeof body.draft === 'boolean') pr.draft = body.draft;
        if (typeof body.base === 'string') pr.base = body.base;
        return sendJson(res, 200, {
          number: pr.number,
          html_url: pr.htmlUrl,
          draft: pr.draft,
          state: 'open',
        });
      }
    }

    throw new HttpError(404, 'Not Found');
  }

  // ── OAuth ───────────────────────────────────────────────────

  async function handleOAuth(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    if (req.method === 'GET' && url.pathname === '/login/oauth/authorize') {
      if (url.searchParams.get('client_id') !== clientId)
        throw new HttpError(400, 'Unknown client_id');
      const redirect = url.searchParams.get('redirect_uri');
      if (!redirect) throw new HttpError(400, 'redirect_uri is required');
      const login = nextLogin ?? [...users.keys()][0];
      nextLogin = null;
      if (!login) throw new HttpError(400, 'fake GitHub has no users');
      const code = randomBytes(10).toString('hex');
      codes.set(code, login);
      const requested = url.searchParams.get('scope');
      if (requested) codeScopes.set(code, requested);
      const target = new URL(redirect);
      target.searchParams.set('code', code);
      const state = url.searchParams.get('state');
      if (state !== null) target.searchParams.set('state', state);
      res.writeHead(302, { location: target.toString() });
      res.end();
      return true;
    }
    if (req.method === 'POST' && url.pathname === '/login/oauth/access_token') {
      const body = await readParams(req);
      if (body.client_id !== clientId || body.client_secret !== clientSecret) {
        sendJson(res, 200, { error: 'incorrect_client_credentials' });
        return true;
      }
      const login = codes.get(String(body.code ?? ''));
      if (!login) {
        sendJson(res, 200, { error: 'bad_verification_code' });
        return true;
      }
      const grantedScope = codeScopes.get(String(body.code));
      codeScopes.delete(String(body.code));
      codes.delete(String(body.code));
      const u = users.get(login)!;
      // Reuse the seeded token so tests and dev know it; a revoked one gets a fresh one.
      let token = u.token;
      if (revoked.has(token)) {
        token = `gho_${randomBytes(16).toString('hex')}`;
        u.token = token;
        u.tokens.add(token);
        tokenOwner.set(token, login);
      }
      issued[login] = token;
      sendJson(res, 200, {
        access_token: token,
        token_type: 'bearer',
        // The default grant, plus `user:email` when the authorize request asked for it.
        scope: grantedScope?.split(/[,\s]+/).includes('user:email')
          ? 'repo,read:org,workflow,user:email'
          : 'repo,read:org,workflow',
      });
      return true;
    }
    return false;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', baseUrl || 'http://127.0.0.1');
      if (await handleOAuth(req, res, url)) return;
      // Dev only (no auth, the fake only): every token issued so far answers 401 from now on.
      if (req.method === 'POST' && url.pathname === '/_gx/revoke-tokens') {
        for (const token of tokenOwner.keys()) revoked.add(token);
        res.writeHead(204);
        res.end();
        return;
      }
      // Dev only: the next `count` pushes answer `status` (429 or 5xx).
      if (req.method === 'POST' && url.pathname === '/_gx/fail-pushes') {
        const p = await readParams(req);
        failPushes(Number(p.count), Number(p.status));
        res.writeHead(204);
        res.end();
        return;
      }
      // Dev only: the repo is deleted (git and API answer 404), or back with `restore: true`.
      if (
        req.method === 'POST' &&
        (url.pathname === '/_gx/delete-repo' ||
          url.pathname === '/_gx/restore-repo')
      ) {
        const p = await readParams(req);
        const fullName = knownRepo(p);
        if (url.pathname === '/_gx/restore-repo' || p.restore === true)
          restoreRepo(fullName);
        else deleteRepo(fullName);
        res.writeHead(204);
        res.end();
        return;
      }
      // Dev only: nobody can push to the repo (403, `permissions.push: false`), or back with `restore: true`.
      if (req.method === 'POST' && url.pathname === '/_gx/remove-push-access') {
        const p = await readParams(req);
        setPushAccess(knownRepo(p), p.restore === true);
        res.writeHead(204);
        res.end();
        return;
      }
      // Dev only: a commit by `someone-else` on the branch, as another person pushing would.
      if (req.method === 'POST' && url.pathname === '/_gx/push-commit') {
        const p = await readParams(req);
        const sha =
          typeof p.repo === 'string' && typeof p.branch === 'string'
            ? await pushCommit({
                repo: p.repo,
                branch: p.branch,
                ...(typeof p.message === 'string'
                  ? { message: p.message }
                  : {}),
              })
            : null;
        if (!sha) throw new HttpError(404, 'Unknown repo or branch');
        sendJson(res, 201, { sha });
        return;
      }
      // Dev only: every REST API call answers `status` (5xx) until `untilMs`.
      if (req.method === 'POST' && url.pathname === '/_gx/fail-api') {
        const p = await readParams(req);
        failApi({ status: Number(p.status), untilMs: Number(p.untilMs) });
        res.writeHead(204);
        res.end();
        return;
      }
      // Dev only: `{ hold: true }` holds every PR creation with no answer until `{ hold: false }`.
      if (req.method === 'POST' && url.pathname === '/_gx/hold-pulls') {
        const p = await readParams(req);
        holdPullRequests(p.hold === true || p.hold === 'true');
        res.writeHead(204);
        res.end();
        return;
      }
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        if (
          holdingPulls &&
          req.method === 'POST' &&
          /^\/api\/repos\/[^/]+\/[^/]+\/pulls$/.test(url.pathname)
        ) {
          await new Promise<void>((resolve) => {
            heldPulls.add(resolve);
            // The caller gave up (a killed server): forget it.
            res.once('close', () => {
              if (heldPulls.delete(resolve)) resolve();
            });
          });
          if (res.destroyed || res.writableEnded) return;
        }
        if (now() < failingApi.untilMs)
          throw new HttpError(failingApi.status, 'Fake GitHub outage');
        await handleApi(req, res, url, url.pathname.slice(4) || '/');
        return;
      }
      const g = /^\/([^/]+)\/([^/]+?)\.git(\/.*)?$/.exec(url.pathname);
      if (g) {
        serveGit(
          req,
          res,
          url,
          decodeURIComponent(g[1]!),
          decodeURIComponent(g[2]!),
        );
        return;
      }
      throw new HttpError(404, 'Not Found');
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      if (err instanceof HttpError) {
        sendJson(res, err.status, { message: err.message }, err.headers);
      } else {
        sendJson(res, 500, { message: String(err) });
      }
    }
  });

  await new Promise<void>((resolve) =>
    server.listen(opts.port ?? 0, '127.0.0.1', resolve),
  );
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;

  return {
    url: baseUrl,
    apiUrl: `${baseUrl}/api`,
    webUrl: baseUrl,
    gitRoot,
    clientId,
    clientSecret,

    addUser(user) {
      users.set(user.login, { ...user, tokens: new Set([user.token]) });
      tokenOwner.set(user.token, user.login);
    },

    addOrg(org) {
      orgs.set(org.login, { ...org });
    },

    async addRepo(input) {
      const fullName = `${input.owner}/${input.name}`;
      if (repos.has(key(fullName)))
        throw new Error(`fake GitHub: repo ${fullName} exists`);
      const r: RepoState = {
        id: input.id ?? nextRepoId++,
        owner: input.owner,
        name: input.name,
        fullName,
        private: input.private ?? true,
        defaultBranch: input.defaultBranch ?? 'main',
        access: new Map(Object.entries(input.access)),
        pulls: [],
      };
      mkdirSync(dirname(bareDir(r)), { recursive: true });
      await git([
        'init',
        '--quiet',
        '--bare',
        '-b',
        r.defaultBranch,
        bareDir(r),
      ]);
      repos.set(key(fullName), r);
      await commitFiles(
        r,
        r.defaultBranch,
        input.files ?? { 'README.md': `# ${input.name}\n` },
        'Initial commit',
      );
      return { id: r.id, fullName };
    },

    commit(fullName, branch, files, message) {
      return commitFiles(repoOrThrow(fullName), branch, files, message);
    },

    branchSha,

    async readFile(fullName, branch, path) {
      const r = repoOrThrow(fullName);
      return tryGit([
        '--git-dir',
        bareDir(r),
        'show',
        `refs/heads/${branch}:${path}`,
      ]);
    },

    async listFiles(fullName, branch) {
      const r = repoOrThrow(fullName);
      const out = await tryGit([
        '--git-dir',
        bareDir(r),
        'ls-tree',
        '-r',
        '--name-only',
        `refs/heads/${branch}`,
      ]);
      return out ? out.split('\n').filter(Boolean) : [];
    },

    pullRequests(fullName) {
      return repoOrThrow(fullName).pulls.map((p) => ({ ...p }));
    },

    setPullRequestState(fullName, number, state) {
      const pr = repoOrThrow(fullName).pulls.find((p) => p.number === number);
      if (!pr) throw new Error(`No pull request #${number} in ${fullName}`);
      pr.state = state === 'open' ? 'open' : 'closed';
      pr.merged = state === 'merged';
    },

    setAccess(fullName, login, access) {
      const r = repoOrThrow(fullName);
      if (access === 'none') r.access.delete(login);
      else r.access.set(login, access);
    },

    revokeToken(token) {
      revoked.add(token);
    },

    failPushes(count, status) {
      failPushes(count, status);
    },

    holdPullRequests(hold) {
      holdPullRequests(hold);
    },
    heldPullRequests() {
      return heldPulls.size;
    },
    failApi(input) {
      failApi(input);
    },

    pushCommit,

    deleteRepo(fullName) {
      deleteRepo(fullName);
    },

    restoreRepo(fullName) {
      restoreRepo(fullName);
    },

    setPushAccess(fullName, allowed) {
      setPushAccess(fullName, allowed);
    },

    nextAuthorizeAs(login) {
      if (!users.has(login))
        throw new Error(`fake GitHub: unknown user ${login}`);
      nextLogin = login;
    },

    issuedTokens() {
      return { ...issued };
    },

    close() {
      return new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => {
          rmSync(gitRoot, { recursive: true, force: true });
          resolve();
        });
      });
    },
  };
}

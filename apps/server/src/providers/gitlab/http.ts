import { GITHUB_SCOPES } from '@graph-execution-cloud/contracts';
import type { Config } from '../../config.js';
import { AppError } from '../../lib/errors.js';
import {
  currentGitToken,
  packGitToken,
  unpackGitToken,
} from '../../lib/git-token.js';
import { githubUnavailable, isRateLimited } from '../github/http.js';
import {
  GitHubTokenRevokedError,
  type GitHubClient,
  type GitHubPullRequest,
  type GitHubRepo,
} from '../github/types.js';

type GitLabConfig = Pick<
  Config,
  'GITLAB_URL' | 'GITLAB_CLIENT_ID' | 'GITLAB_CLIENT_SECRET' | 'PUBLIC_API_URL'
>;

/** GitLab's Developer role: the lowest that can push. */
const DEVELOPER = 30;
/** Covers the REST API and git over HTTPS. */
const SCOPE = 'api';
const DRAFT = /^\s*(?:\[draft\]|\(draft\)|draft:)\s*/i;

interface RawAccess {
  access_level: number;
}
interface RawProject {
  id: number;
  path_with_namespace: string;
  visibility: string;
  default_branch: string | null;
  namespace: { full_path: string; kind: string };
  permissions?: {
    project_access: RawAccess | null;
    group_access: RawAccess | null;
  };
}
interface RawUser {
  id: number;
  username: string;
  email?: string | null;
  confirmed_at?: string | null;
}
interface RawMergeRequest {
  iid: number;
  web_url: string;
  title: string;
  state: string;
  source_branch: string;
  description: string | null;
}
interface RawTokens {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  error?: string;
}

function toRepo(p: RawProject, canPush: boolean): GitHubRepo {
  return {
    id: p.id,
    fullName: p.path_with_namespace,
    private: p.visibility !== 'public',
    // An empty project has no default branch yet.
    defaultBranch: p.default_branch ?? 'main',
    ownerLogin: p.namespace.full_path,
    ownerType: p.namespace.kind === 'group' ? 'Organization' : 'User',
    canPush,
  };
}

const project = (fullName: string) =>
  `/projects/${encodeURIComponent(fullName)}`;
const withDraft = (title: string, draft: boolean) =>
  `${draft ? 'Draft: ' : ''}${title.replace(DRAFT, '')}`;

/**
 * A GitLab server (`GIT_HOST=gitlab`) behind the same interface as GitHub: projects are repos
 * (their full path, groups included, is the name) and merge requests are pull requests.
 */
export class HttpGitLabClient implements GitHubClient {
  private readonly web: string;
  private readonly api: string;

  constructor(private readonly config: GitLabConfig) {
    this.web = config.GITLAB_URL.replace(/\/+$/, '');
    this.api = `${this.web}/api/v4`;
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
    } catch {
      throw githubUnavailable(0);
    }
  }

  /** Calls the REST API. 404 → null; 401 → revoked; other errors → 502. */
  private async call<T>(
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ data: T; res: Response } | null> {
    const { access } = unpackGitToken(currentGitToken(token));
    const res = await this.fetch(`${this.api}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${access}`,
        accept: 'application/json',
        'user-agent': 'gx-cloud',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401) throw new GitHubTokenRevokedError();
    if (res.status === 404) return null;
    if (!res.ok) throw githubUnavailable(res.status, isRateLimited(res));
    const text = await res.text();
    return { data: (text ? JSON.parse(text) : undefined) as T, res };
  }

  private async callOrThrow<T>(
    token: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<T> {
    const r = await this.call<T>(token, method, path, body);
    if (!r) throw githubUnavailable(404);
    return r.data;
  }

  /** Every page of a list. Pages are counted, not followed: a proxy can break the `Link` header's URLs. */
  private async list<T>(token: string, path: string): Promise<T[]> {
    const out: T[] = [];
    let page = '1';
    for (let i = 0; page && i < 100; i++) {
      const r = await this.call<T[]>(
        token,
        'GET',
        `${path}&per_page=100&page=${page}`,
      );
      if (!r) throw githubUnavailable(404);
      out.push(...r.data);
      page = r.res.headers.get('x-next-page') ?? '';
    }
    return out;
  }

  private get redirectUri(): string {
    return `${this.config.PUBLIC_API_URL.replace(/\/$/, '')}/api/v1/github/callback`;
  }

  authorizeUrl(state: string): string {
    const q = new URLSearchParams({
      client_id: this.config.GITLAB_CLIENT_ID,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      scope: SCOPE,
      state,
    });
    return `${this.web}/oauth/authorize?${q}`;
  }

  /** The `api` scope covers the user's email too. */
  signInAuthorizeUrl(state: string): string {
    return this.authorizeUrl(state);
  }

  /** `POST /oauth/token`. Null when GitLab refuses the code or the refresh token (400, 401). */
  private async tokens(params: Record<string, string>): Promise<string | null> {
    const res = await this.fetch(`${this.web}/oauth/token`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'gx-cloud',
      },
      body: JSON.stringify({
        client_id: this.config.GITLAB_CLIENT_ID,
        client_secret: this.config.GITLAB_CLIENT_SECRET,
        redirect_uri: this.redirectUri,
        ...params,
      }),
    });
    if (!res.ok && res.status !== 400 && res.status !== 401)
      throw githubUnavailable(res.status);
    const body = (await res.json().catch(() => ({}))) as RawTokens;
    // Our own client ID or secret is wrong: the user's connection is fine.
    if (body.error === 'invalid_client') throw githubUnavailable(res.status);
    if (!body.access_token || !body.refresh_token) return null;
    return packGitToken({
      access: body.access_token,
      refresh: body.refresh_token,
      expiresAt: Date.now() + (body.expires_in ?? 7200) * 1000,
    });
  }

  async exchangeCode(
    code: string,
  ): Promise<{ token: string; scopes: string[] }> {
    const token = await this.tokens({ grant_type: 'authorization_code', code });
    if (!token)
      throw new AppError(
        400,
        'github_oauth_failed',
        'GitLab didn’t confirm the connection. Try connecting GitLab again.',
      );
    // `api` grants everything GitHub's scopes stand for, so nothing shows as missing.
    return { token, scopes: [...GITHUB_SCOPES] };
  }

  async refreshToken(token: string): Promise<string> {
    const { refresh } = unpackGitToken(token);
    const next =
      refresh &&
      (await this.tokens({
        grant_type: 'refresh_token',
        refresh_token: refresh,
      }));
    if (!next) throw new GitHubTokenRevokedError();
    return next;
  }

  async listEmails(token: string) {
    const u = await this.callOrThrow<RawUser>(token, 'GET', '/user');
    return u.email
      ? [{ email: u.email, primary: true, verified: Boolean(u.confirmed_at) }]
      : [];
  }

  async getUser(token: string): Promise<{ id: number; login: string }> {
    const u = await this.callOrThrow<RawUser>(token, 'GET', '/user');
    return { id: u.id, login: u.username };
  }

  /** The projects the user can push to. */
  async listRepos(token: string): Promise<GitHubRepo[]> {
    const projects = await this.list<RawProject>(
      token,
      `/projects?archived=false&membership=true&min_access_level=${DEVELOPER}`,
    );
    return projects.map((p) => toRepo(p, true));
  }

  async listOrgs(token: string): Promise<{ login: string }[]> {
    const groups = await this.list<{ full_path: string }>(
      token,
      `/groups?min_access_level=${DEVELOPER}`,
    );
    return groups.map((g) => ({ login: g.full_path }));
  }

  async getRepo(token: string, fullName: string): Promise<GitHubRepo | null> {
    const r = await this.call<RawProject>(token, 'GET', project(fullName));
    if (!r) return null;
    const { project_access: own, group_access: group } = r.data.permissions ?? {
      project_access: null,
      group_access: null,
    };
    let level = Math.max(own?.access_level ?? 0, group?.access_level ?? 0);
    if (level < DEVELOPER) {
      // `permissions` leaves out access that comes from a parent group or a shared group.
      const me = await this.getUser(token);
      const member = await this.call<RawAccess>(
        token,
        'GET',
        `${project(fullName)}/members/all/${me.id}`,
      );
      level = Math.max(level, member?.data.access_level ?? 0);
    }
    return toRepo(r.data, level >= DEVELOPER);
  }

  async getFileContent(
    token: string,
    fullName: string,
    path: string,
    ref: string,
  ) {
    const r = await this.call<{ content?: string }>(
      token,
      'GET',
      `${project(fullName)}/repository/files/${encodeURIComponent(path)}?ref=${encodeURIComponent(ref)}`,
    );
    if (typeof r?.data.content !== 'string') return null;
    return { content: Buffer.from(r.data.content, 'base64').toString('utf8') };
  }

  async getBranchSha(token: string, fullName: string, branch: string) {
    const r = await this.call<{ commit: { id: string } }>(
      token,
      'GET',
      `${project(fullName)}/repository/branches/${encodeURIComponent(branch)}`,
    );
    return r ? r.data.commit.id : null;
  }

  async createPullRequest(
    token: string,
    input: Parameters<GitHubClient['createPullRequest']>[1],
  ): Promise<{ number: number; url: string }> {
    const mr = await this.callOrThrow<RawMergeRequest>(
      token,
      'POST',
      `${project(input.fullName)}/merge_requests`,
      {
        source_branch: input.head,
        target_branch: input.base,
        title: withDraft(input.title, input.draft),
        description: input.body,
      },
    );
    return { number: mr.iid, url: mr.web_url };
  }

  private mergeRequest(
    token: string,
    input: { fullName: string; number: number },
  ) {
    return this.call<RawMergeRequest>(
      token,
      'GET',
      `${project(input.fullName)}/merge_requests/${input.number}`,
    );
  }

  async updatePullRequest(
    token: string,
    input: Parameters<GitHubClient['updatePullRequest']>[1],
  ): Promise<void> {
    const body: Record<string, unknown> = {};
    if (input.body !== undefined) body.description = input.body;
    if (input.base !== undefined) body.target_branch = input.base;
    if (input.title !== undefined || input.draft !== undefined) {
      // Draft is a prefix of the title, so either one needs the other.
      let { title, draft } = input;
      if (title === undefined || draft === undefined) {
        const mr = await this.mergeRequest(token, input);
        if (!mr) throw githubUnavailable(404);
        title ??= mr.data.title;
        draft ??= DRAFT.test(mr.data.title);
      }
      body.title = withDraft(title, draft);
    }
    if (Object.keys(body).length === 0) return;
    await this.callOrThrow(
      token,
      'PUT',
      `${project(input.fullName)}/merge_requests/${input.number}`,
      body,
    );
  }

  async getPullRequestBody(
    token: string,
    input: { fullName: string; number: number },
  ) {
    const mr = await this.mergeRequest(token, input);
    return mr ? (mr.data.description ?? '') : null;
  }

  async getPullRequest(
    token: string,
    input: { fullName: string; number: number },
  ): Promise<GitHubPullRequest | null> {
    const mr = await this.mergeRequest(token, input);
    if (!mr) return null;
    const { state } = mr.data;
    return {
      state:
        state === 'merged' ? 'merged' : state === 'opened' ? 'open' : 'closed',
      head: mr.data.source_branch,
      body: mr.data.description ?? '',
    };
  }

  async checkToken(token: string): Promise<'valid' | 'revoked'> {
    try {
      await this.getUser(token);
      return 'valid';
    } catch (err) {
      if (err instanceof GitHubTokenRevokedError) return 'revoked';
      throw err;
    }
  }

  async revokeGrant(token: string): Promise<void> {
    const { access, refresh } = unpackGitToken(token);
    for (const t of [refresh, access]) {
      if (!t) continue;
      const res = await this.fetch(`${this.web}/oauth/revoke`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': 'gx-cloud',
        },
        body: JSON.stringify({
          client_id: this.config.GITLAB_CLIENT_ID,
          client_secret: this.config.GITLAB_CLIENT_SECRET,
          token: t,
        }),
      });
      if (!res.ok) throw githubUnavailable(res.status);
    }
  }

  gitUrl(fullName: string): string {
    return `${this.web}/${fullName}.git`;
  }
}

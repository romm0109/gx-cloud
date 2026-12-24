import { GITHUB_SCOPES } from '@graph-execution-cloud/contracts';
import type { Config } from '../../config.js';
import { AppError } from '../../lib/errors.js';
import {
  GitHubTokenRevokedError,
  type GitHubClient,
  type GitHubPullRequest,
  type GitHubRepo,
} from './types.js';

type GitHubConfig = Pick<
  Config,
  | 'GITHUB_API_URL'
  | 'GITHUB_WEB_URL'
  | 'GITHUB_CLIENT_ID'
  | 'GITHUB_CLIENT_SECRET'
  | 'PUBLIC_API_URL'
>;

/**
 * GitHub didn't answer as expected: a 502 `github_unavailable` for our own callers, keeping what
 * GitHub really said in `githubStatus` (its HTTP status, `0` for a network error or a timeout,
 * null when the answer was ok but unusable), so `publish_slice` can tell a transient error
 * (5xx, 429, network) from one that won't go away.
 */
export class GitHubUnavailableError extends AppError {
  constructor(
    readonly githubStatus: number | null = null,
    /** A 403 from a (secondary) rate limit (`retry-after`, `x-ratelimit-remaining: 0`): transient, not a lost access. */
    readonly rateLimited = false,
  ) {
    super(
      502,
      'github_unavailable',
      'GitHub didn’t answer. Try again in a minute.',
    );
    this.name = 'GitHubUnavailableError';
  }
}

export const githubUnavailable = (status: number | null = null, rateLimited = false) =>
  new GitHubUnavailableError(status, rateLimited);

/** Whether GitHub's answer says a rate limit was hit (a 403 or 429 with `retry-after` or no requests left). */
export const isRateLimited = (res: Pick<Response, 'headers'>): boolean =>
  res.headers.get('retry-after') !== null || res.headers.get('x-ratelimit-remaining') === '0';

interface RawRepo {
  id: number;
  full_name: string;
  private: boolean;
  default_branch: string;
  owner: { login: string; type: string };
  permissions?: { push?: boolean };
}

function toRepo(r: RawRepo): GitHubRepo {
  return {
    id: r.id,
    fullName: r.full_name,
    private: r.private,
    defaultBranch: r.default_branch,
    ownerLogin: r.owner.login,
    ownerType: r.owner.type === 'Organization' ? 'Organization' : 'User',
    canPush: Boolean(r.permissions?.push),
  };
}

function nextLink(header: string | null): string | null {
  if (!header) return null;
  for (const part of header.split(',')) {
    const m = /<([^>]+)>\s*;\s*rel="next"/.exec(part);
    if (m) return m[1]!;
  }
  return null;
}

const repoPath = (fullName: string) =>
  fullName
    .split('/')
    .map((s) => encodeURIComponent(s))
    .join('/');

export class HttpGitHubClient implements GitHubClient {
  private readonly api: string;
  private readonly web: string;

  constructor(private readonly config: GitHubConfig) {
    this.api = config.GITHUB_API_URL.replace(/\/$/, '');
    this.web = config.GITHUB_WEB_URL.replace(/\/$/, '');
  }

  private async fetch(url: string, init: RequestInit): Promise<Response> {
    try {
      return await fetch(url, {
        ...init,
        signal: init.signal ?? AbortSignal.timeout(30_000),
      });
    } catch {
      // A network error or the 30 s timeout.
      throw githubUnavailable(0);
    }
  }

  /** Calls the REST API with the user's token. 404 → null; 401 → revoked; other errors → 502. */
  private async call<T>(
    token: string,
    method: string,
    pathOrUrl: string,
    body?: unknown,
  ): Promise<{ data: T; res: Response } | null> {
    const url = pathOrUrl.startsWith('http')
      ? pathOrUrl
      : `${this.api}${pathOrUrl}`;
    const res = await this.fetch(url, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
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

  /** Calls the applications API with the OAuth App's client credentials. */
  private async appCall(
    method: string,
    path: string,
    token: string,
  ): Promise<Response> {
    const basic = Buffer.from(
      `${this.config.GITHUB_CLIENT_ID}:${this.config.GITHUB_CLIENT_SECRET}`,
    ).toString('base64');
    return this.fetch(`${this.api}${path}`, {
      method,
      headers: {
        authorization: `Basic ${basic}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'gx-cloud',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ access_token: token }),
    });
  }

  private buildAuthorizeUrl(state: string, scopes: readonly string[]): string {
    const redirect = `${this.config.PUBLIC_API_URL.replace(/\/$/, '')}/api/v1/github/callback`;
    return (
      `${this.web}/login/oauth/authorize?client_id=${encodeURIComponent(this.config.GITHUB_CLIENT_ID)}` +
      `&scope=${scopes.map(encodeURIComponent).join('%20')}&state=${encodeURIComponent(state)}&redirect_uri=${encodeURIComponent(redirect)}`
    );
  }

  authorizeUrl(state: string): string {
    return this.buildAuthorizeUrl(state, GITHUB_SCOPES);
  }

  signInAuthorizeUrl(state: string): string {
    return this.buildAuthorizeUrl(state, [...GITHUB_SCOPES, 'user:email']);
  }

  async listEmails(
    token: string,
  ): Promise<{ email: string; primary: boolean; verified: boolean }[]> {
    const res = await this.fetch(`${this.api}/user/emails`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'gx-cloud',
      },
    });
    if (res.status === 403 || res.status === 404) return [];
    if (res.status === 401) throw new GitHubTokenRevokedError();
    if (!res.ok) throw githubUnavailable(res.status, isRateLimited(res));
    let raw: { email: string; primary: boolean; verified: boolean }[];
    try {
      raw = (await res.json()) as typeof raw;
    } catch {
      throw githubUnavailable(null);
    }
    if (!Array.isArray(raw)) throw githubUnavailable(null);
    return raw.map((e) => ({
      email: e.email,
      primary: Boolean(e.primary),
      verified: Boolean(e.verified),
    }));
  }

  async exchangeCode(
    code: string,
  ): Promise<{ token: string; scopes: string[] }> {
    const res = await this.fetch(`${this.web}/login/oauth/access_token`, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'gx-cloud',
      },
      body: JSON.stringify({
        client_id: this.config.GITHUB_CLIENT_ID,
        client_secret: this.config.GITHUB_CLIENT_SECRET,
        code,
      }),
    });
    if (!res.ok) throw githubUnavailable(res.status);
    const body = (await res.json()) as {
      access_token?: string;
      scope?: string;
      error?: string;
    };
    if (!body.access_token) {
      throw new AppError(
        400,
        'github_oauth_failed',
        'GitHub didn’t confirm the connection. Try connecting GitHub again.',
        body.error ? { githubError: body.error } : undefined,
      );
    }
    return {
      token: body.access_token,
      scopes: (body.scope ?? '').split(/[,\s]+/).filter(Boolean),
    };
  }

  async getUser(token: string): Promise<{ id: number; login: string }> {
    const u = await this.callOrThrow<{ id: number; login: string }>(
      token,
      'GET',
      '/user',
    );
    return { id: u.id, login: u.login };
  }

  async listRepos(token: string): Promise<GitHubRepo[]> {
    const out: GitHubRepo[] = [];
    let url: string | null = `${this.api}/user/repos?per_page=100&page=1`;
    for (let i = 0; url && i < 100; i++) {
      const r: { data: RawRepo[]; res: Response } | null = await this.call<
        RawRepo[]
      >(token, 'GET', url);
      if (!r) throw githubUnavailable(404);
      out.push(...r.data.map(toRepo));
      url = nextLink(r.res.headers.get('link'));
    }
    return out;
  }

  async listOrgs(token: string): Promise<{ login: string }[]> {
    const orgs = await this.callOrThrow<{ login: string }[]>(
      token,
      'GET',
      '/user/orgs?per_page=100',
    );
    return orgs.map((o) => ({ login: o.login }));
  }

  async getRepo(token: string, fullName: string): Promise<GitHubRepo | null> {
    const r = await this.call<RawRepo>(
      token,
      'GET',
      `/repos/${repoPath(fullName)}`,
    );
    return r ? toRepo(r.data) : null;
  }

  async getFileContent(
    token: string,
    fullName: string,
    path: string,
    ref: string,
  ): Promise<{ content: string } | null> {
    const encodedPath = path
      .split('/')
      .map((s) => encodeURIComponent(s))
      .join('/');
    const r = await this.call<{
      type?: string;
      content?: string;
      encoding?: string;
    }>(
      token,
      'GET',
      `/repos/${repoPath(fullName)}/contents/${encodedPath}?ref=${encodeURIComponent(ref)}`,
    );
    if (!r || Array.isArray(r.data) || r.data?.type !== 'file') return null;
    if (typeof r.data.content !== 'string') return null;
    return {
      content: Buffer.from(r.data.content, 'base64').toString('utf8'),
    };
  }

  async getBranchSha(
    token: string,
    fullName: string,
    branch: string,
  ): Promise<string | null> {
    const r = await this.call<{ commit: { sha: string } }>(
      token,
      'GET',
      `/repos/${repoPath(fullName)}/branches/${encodeURIComponent(branch)}`,
    );
    return r ? r.data.commit.sha : null;
  }

  async createPullRequest(
    token: string,
    input: {
      fullName: string;
      head: string;
      base: string;
      title: string;
      body: string;
      draft: boolean;
    },
  ): Promise<{ number: number; url: string }> {
    const pr = await this.callOrThrow<{ number: number; html_url: string }>(
      token,
      'POST',
      `/repos/${repoPath(input.fullName)}/pulls`,
      {
        title: input.title,
        head: input.head,
        base: input.base,
        body: input.body,
        draft: input.draft,
      },
    );
    return { number: pr.number, url: pr.html_url };
  }

  async updatePullRequest(
    token: string,
    input: {
      fullName: string;
      number: number;
      title?: string;
      body?: string;
      draft?: boolean;
      base?: string;
    },
  ): Promise<void> {
    const path = `/repos/${repoPath(input.fullName)}/pulls/${input.number}`;
    const body: Record<string, unknown> = {};
    if (input.title !== undefined) body.title = input.title;
    if (input.body !== undefined) body.body = input.body;
    if (input.base !== undefined) body.base = input.base;
    if (Object.keys(body).length > 0)
      await this.callOrThrow(token, 'PATCH', path, body);
    if (input.draft === undefined) return;
    // The REST API can't change a PR between draft and ready: GraphQL's
    // markPullRequestReadyForReview / convertPullRequestToDraft can.
    const pr = await this.callOrThrow<{ node_id: string; draft?: boolean }>(
      token,
      'GET',
      path,
    );
    if (Boolean(pr.draft) === input.draft) return;
    const mutation = input.draft
      ? 'convertPullRequestToDraft'
      : 'markPullRequestReadyForReview';
    const res = await this.callOrThrow<{ errors?: { message: string }[] }>(
      token,
      'POST',
      '/graphql',
      {
        query: `mutation($id: ID!) { ${mutation}(input: { pullRequestId: $id }) { pullRequest { isDraft } } }`,
        variables: { id: pr.node_id },
      },
    );
    if (res?.errors?.length) throw githubUnavailable();
  }

  async getPullRequestBody(
    token: string,
    input: { fullName: string; number: number },
  ): Promise<string | null> {
    const path = `/repos/${repoPath(input.fullName)}/pulls/${input.number}`;
    const r = await this.call<{ body?: string | null }>(token, 'GET', path);
    if (!r) return null;
    return r.data.body ?? '';
  }

  async getPullRequest(
    token: string,
    input: { fullName: string; number: number },
  ): Promise<GitHubPullRequest | null> {
    const path = `/repos/${repoPath(input.fullName)}/pulls/${input.number}`;
    const r = await this.call<{
      state: string;
      merged?: boolean;
      head: { ref: string };
      body?: string | null;
    }>(token, 'GET', path);
    if (!r) return null;
    return {
      state: r.data.merged
        ? 'merged'
        : r.data.state === 'open'
          ? 'open'
          : 'closed',
      head: r.data.head.ref,
      body: r.data.body ?? '',
    };
  }

  async checkToken(token: string): Promise<'valid' | 'revoked'> {
    const res = await this.appCall(
      'POST',
      `/applications/${encodeURIComponent(this.config.GITHUB_CLIENT_ID)}/token`,
      token,
    );
    if (res.status === 200) return 'valid';
    if (res.status === 404 || res.status === 422) return 'revoked';
    throw githubUnavailable(res.status);
  }

  async revokeGrant(token: string): Promise<void> {
    const res = await this.appCall(
      'DELETE',
      `/applications/${encodeURIComponent(this.config.GITHUB_CLIENT_ID)}/grant`,
      token,
    );
    if (res.status === 204 || res.status === 404 || res.status === 422) return;
    throw githubUnavailable(res.status);
  }

  gitUrl(fullName: string): string {
    return `${this.web}/${fullName}.git`;
  }
}

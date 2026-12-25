export interface GitHubRepo {
  id: number;
  fullName: string;
  private: boolean;
  defaultBranch: string;
  ownerLogin: string;
  ownerType: 'User' | 'Organization';
  canPush: boolean;
}

export interface GitHubPullRequest {
  state: 'open' | 'closed' | 'merged';
  /** The branch it merges from. */
  head: string;
  body: string;
}

export interface GitHubClient {
  authorizeUrl(state: string): string;
  /** Like `authorizeUrl`, and also asks for `user:email`. */
  signInAuthorizeUrl(state: string): string;
  /** The user's emails; `[]` when GitHub won't say (403, 404). */
  listEmails(
    token: string,
  ): Promise<{ email: string; primary: boolean; verified: boolean }[]>;
  exchangeCode(code: string): Promise<{ token: string; scopes: string[] }>;
  /** Only where tokens expire (GitLab): a new one for the old, which stops working. Throws `GitHubTokenRevokedError`. */
  refreshToken?(token: string): Promise<string>;
  getUser(token: string): Promise<{ id: number; login: string }>;
  listRepos(token: string): Promise<GitHubRepo[]>;
  listOrgs(token: string): Promise<{ login: string }[]>;
  getRepo(token: string, fullName: string): Promise<GitHubRepo | null>;
  /** One file of a repo at a ref, decoded as UTF-8; null when missing or not a file. */
  getFileContent(
    token: string,
    fullName: string,
    path: string,
    ref: string,
  ): Promise<{ content: string } | null>;
  getBranchSha(
    token: string,
    fullName: string,
    branch: string,
  ): Promise<string | null>;
  createPullRequest(
    token: string,
    input: {
      fullName: string;
      head: string;
      base: string;
      title: string;
      body: string;
      draft: boolean;
    },
  ): Promise<{ number: number; url: string }>;
  updatePullRequest(
    token: string,
    input: {
      fullName: string;
      number: number;
      title?: string;
      body?: string;
      draft?: boolean;
      /** The branch the PR merges into. */
      base?: string;
    },
  ): Promise<void>;
  /** The PR's description as it is on GitHub now; null when the PR isn't found. */
  getPullRequestBody(
    token: string,
    input: { fullName: string; number: number },
  ): Promise<string | null>;
  /** Whether the PR is open, closed or merged, its head branch and its description; null when it isn't found. */
  getPullRequest(
    token: string,
    input: { fullName: string; number: number },
  ): Promise<GitHubPullRequest | null>;
  checkToken(token: string): Promise<'valid' | 'revoked'>;
  revokeGrant(token: string): Promise<void>;
  gitUrl(fullName: string): string;
}

/** Thrown when GitHub answers 401: the user revoked our access. */
export class GitHubTokenRevokedError extends Error {
  readonly status = 401;
  constructor() {
    super('GitHub rejected the token');
    this.name = 'GitHubTokenRevokedError';
  }
}

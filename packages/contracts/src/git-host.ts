/**
 * Where the repos are: GitHub, or a GitLab server (`GIT_HOST`). One per process, set once at the
 * start: the server's from its config, the dashboard's from `GET /auth/methods`.
 *
 * The code and the API say `github` for both. Only what people read changes.
 */
export interface GitHost {
  kind: 'github' | 'gitlab';
  /** Its website, without a trailing slash. */
  url: string;
}

export const GITHUB: GitHost = { kind: 'github', url: 'https://github.com' };

let host: GitHost = GITHUB;

export function setGitHost(h: GitHost): void {
  host = h;
}

export const gitHost = (): GitHost => host;

export const gitHostName = (): 'GitHub' | 'GitLab' =>
  host.kind === 'gitlab' ? 'GitLab' : 'GitHub';

/** One of our own texts, with GitHub's name changed to the git host's. Never pass a user's text. */
export const gitHostText = (text: string): string =>
  host.kind === 'gitlab' ? text.replace(/\bGitHub\b/g, 'GitLab') : text;

export const repoUrl = (fullName: string): string => `${host.url}/${fullName}`;

export const pullRequestUrl = (fullName: string, number: number): string =>
  host.kind === 'gitlab'
    ? `${host.url}/${fullName}/-/merge_requests/${number}`
    : `${host.url}/${fullName}/pull/${number}`;

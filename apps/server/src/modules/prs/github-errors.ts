import { GitHubUnavailableError } from '../../providers/github/http.js';
import { gitHttpStatus } from './git.js';

/** The HTTP status GitHub answered with (`0`: a network error or a timeout), from git or the REST client. */
export function githubStatusOf(err: unknown): number | null {
  if (err instanceof GitHubUnavailableError) return err.githubStatus;
  return gitHttpStatus(err);
}

/**
 * Whether a GitHub error is worth waiting out (`publish_slice` retries it for up to 6 h): a 5xx,
 * a 429 or a network error, from a git push/fetch or a REST call. A 401 isn't (the token is
 * revoked: the publish waits for GitHub), nor any other 4xx.
 */
export function isGitHubTransient(err: unknown): boolean {
  const status = githubStatusOf(err);
  if (status === null) return false;
  if (status === 403) return rateLimited(err);
  return status === 0 || status === 429 || (status >= 500 && status <= 599);
}

const rateLimited = (err: unknown): boolean =>
  err instanceof GitHubUnavailableError && err.rateLimited;

/**
 * Whether we lost access to the repo (R4.5): a 404 for it, or a 403 that means no push access,
 * from a git push/fetch or a REST call while publishing. A 403 from a (secondary) rate limit
 * (`retry-after`, `x-ratelimit-remaining: 0`) isn't: it's transient. The publish holds as
 * `repo_access_lost`, the GitHub connection stays connected.
 */
export function repoAccessLost(err: unknown): boolean {
  const status = githubStatusOf(err);
  if (status === 404) return true;
  return status === 403 && !rateLimited(err);
}

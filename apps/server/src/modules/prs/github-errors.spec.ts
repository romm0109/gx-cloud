import { GitHubUnavailableError } from '../../providers/github/http.js';
import { GitHubTokenRevokedError } from '../../providers/github/types.js';
import { GitCommandError, gitHttpStatus } from './git.js';
import { githubStatusOf, isGitHubTransient, repoAccessLost } from './github-errors.js';
import { isRevoked } from './jobs.js';

const gitErr = (stderr: string) => new GitCommandError(`git push failed (128): ${stderr}`);

describe('gitHttpStatus', () => {
  it('reads the HTTP status from git’s stderr, 0 for a network error', () => {
    expect(
      gitHttpStatus(gitErr("fatal: unable to access 'http://x/a.git/': The requested URL returned error: 502")),
    ).toBe(502);
    expect(gitHttpStatus(gitErr('The requested URL returned error: 429'))).toBe(429);
    for (const msg of [
      "fatal: unable to access 'https://github.com/a.git/': Could not resolve host: github.com",
      'Failed to connect to 127.0.0.1 port 1 after 0 ms: Connection refused',
      'Connection timed out after 30000 milliseconds',
      'error: RPC failed; HTTP 503 curl 22 The requested URL returned error',
    ])
      expect(gitHttpStatus(gitErr(msg)), msg).toBe(0);
    expect(gitHttpStatus(gitErr('fatal: bad object deadbeef'))).toBeNull();
    expect(gitHttpStatus(new Error('The requested URL returned error: 502'))).toBeNull();
  });
});

describe('isGitHubTransient', () => {
  it('is true for 5xx, 429 and network errors from git or the REST client', () => {
    expect(isGitHubTransient(gitErr('The requested URL returned error: 500'))).toBe(true);
    expect(isGitHubTransient(gitErr('The requested URL returned error: 429'))).toBe(true);
    expect(isGitHubTransient(gitErr('Could not resolve host: github.com'))).toBe(true);
    expect(isGitHubTransient(new GitHubUnavailableError(503))).toBe(true);
    expect(isGitHubTransient(new GitHubUnavailableError(0))).toBe(true);
    expect(githubStatusOf(new GitHubUnavailableError(422))).toBe(422);
  });

  it('is false for a 401 (revoked), other 4xx and anything else', () => {
    const revoked = gitErr('The requested URL returned error: 401');
    expect(isRevoked(revoked)).toBe(true);
    expect(isGitHubTransient(revoked)).toBe(false);
    expect(isGitHubTransient(new GitHubTokenRevokedError())).toBe(false);
    expect(isGitHubTransient(new GitHubUnavailableError(422))).toBe(false);
    expect(isGitHubTransient(new GitHubUnavailableError(403))).toBe(false);
    expect(isGitHubTransient(new GitHubUnavailableError(null))).toBe(false);
    expect(isGitHubTransient(new Error('boom'))).toBe(false);
  });
});

describe('isRevoked: workflow scope', () => {
  it('treats a push GitHub refused for a missing workflow scope as revoked, not lost access', () => {
    const rejected = gitErr(
      " ! [remote rejected] gx/run_x-s1 -> gx/run_x-s1 (refusing to allow an OAuth App to create or update workflow `.github/workflows/ci.yml` without `workflow` scope)\nerror: failed to push some refs to 'https://github.com/acme/api.git'",
    );
    expect(isRevoked(rejected)).toBe(true);
    expect(isGitHubTransient(rejected)).toBe(false);
    expect(repoAccessLost(rejected)).toBe(false);
    expect(isRevoked(gitErr(' ! [remote rejected] main -> main (protected branch hook declined)'))).toBe(false);
  });
});

describe('repoAccessLost', () => {
  it('is true for a 404 for the repo and a 403 for no push access, from git or the REST client', () => {
    expect(repoAccessLost(gitErr("remote: Repository not found.\nfatal: repository 'http://x/a/b.git/' not found"))).toBe(true);
    expect(repoAccessLost(gitErr('The requested URL returned error: 404'))).toBe(true);
    expect(
      repoAccessLost(
        gitErr("remote: Permission to acme/api.git denied to alice.\nfatal: unable to access 'http://x/acme/api.git/': The requested URL returned error: 403"),
      ),
    ).toBe(true);
    expect(repoAccessLost(gitErr('remote: Permission to acme/api.git denied to alice.'))).toBe(true);
    expect(repoAccessLost(new GitHubUnavailableError(404))).toBe(true);
    expect(repoAccessLost(new GitHubUnavailableError(403))).toBe(true);
  });

  it('is false for a rate-limit 403 (transient), a 401, a 5xx and anything else', () => {
    const limited = new GitHubUnavailableError(403, true);
    expect(repoAccessLost(limited)).toBe(false);
    expect(isGitHubTransient(limited)).toBe(true);
    expect(repoAccessLost(gitErr('The requested URL returned error: 401'))).toBe(false);
    expect(repoAccessLost(new GitHubTokenRevokedError())).toBe(false);
    expect(repoAccessLost(new GitHubUnavailableError(502))).toBe(false);
    expect(repoAccessLost(gitErr('The requested URL returned error: 500'))).toBe(false);
    expect(repoAccessLost(new GitHubUnavailableError(0))).toBe(false);
    expect(repoAccessLost(new Error('boom'))).toBe(false);
  });
});

import { execFile, spawn } from 'node:child_process';
import { redact } from '@graph-execution-cloud/shared';
import {
  currentGitToken,
  gitBasicAuth,
  holdGitToken,
  unpackGitToken,
} from '../../lib/git-token.js';

/**
 * Thin wrappers over the git CLI for `publish_slice`. Always `execFile` with an argument list,
 * never a shell string. The GitHub token goes in an environment variable git reads as config
 * (`http.extraHeader`), never in a URL or an argument, and the env is never logged.
 */

export class GitCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GitCommandError';
  }
}

/**
 * Whether git failed because GitHub rejected the token (HTTP 401). With prompts off, git
 * reports it as "Authentication failed" or "could not read Username".
 */
export function isGitAuthFailure(err: unknown): boolean {
  return (
    err instanceof GitCommandError &&
    /Authentication failed|could not read Username|terminal prompts disabled|returned error: 401/i.test(
      err.message,
    )
  );
}

/**
 * Whether GitHub refused the push because the token lacks the `workflow` scope: the branch changes
 * a file under `.github/workflows/`. It needs the same fix as a revoked token (reconnect GitHub,
 * which grants the scope), so publishing waits for GitHub instead of failing.
 */
export function isGitWorkflowScopeRejection(err: unknown): boolean {
  return (
    err instanceof GitCommandError &&
    /refusing to allow an? (OAuth App|GitHub App|Personal Access Token) to create or update workflow/i.test(
      err.message,
    )
  );
}

/**
 * The HTTP status a failed git network command got from GitHub, from its stderr: the status of
 * "The requested URL returned error: <status>", `0` for a network error (host not found,
 * connection refused or timed out, an `RPC failed; HTTP 5xx` mid-transfer), 404 for "Repository not
 * found", 403 for "Permission to <repo> denied", null otherwise.
 */
export function gitHttpStatus(err: unknown): number | null {
  if (!(err instanceof GitCommandError)) return null;
  const m = /The requested URL returned error: (\d{3})/.exec(err.message);
  if (m) return Number(m[1]);
  // GitHub's own wording when the repo is gone (or hidden) and when the token can't push.
  if (/Repository not found|repository '[^']*' not found/i.test(err.message))
    return 404;
  if (/Permission to \S+ denied/i.test(err.message)) return 403;
  if (
    /Could not resolve host|Connection refused|Connection timed out|Failed to connect|RPC failed; HTTP 5\d\d/i.test(
      err.message,
    )
  )
    return 0;
  return null;
}

export interface GitRunOptions {
  cwd: string;
  /** The user's GitHub token, sent as `Authorization: Basic` for network commands. */
  token?: string;
  /** Extra environment (author and committer, `GIT_INDEX_FILE`). */
  env?: Record<string, string>;
  input?: string | Buffer;
  /** Return stdout as a Buffer. */
  binary?: boolean;
}

/** The environment of every git call: no user or system config, no prompts, the token as config. */
export function gitEnv(
  opts: Pick<GitRunOptions, 'token' | 'env'> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    TMPDIR: process.env.TMPDIR,
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_COUNT: '0',
    // The CA of a git host inside an organization (deploy/openshift, `CA_CONFIGMAP`).
    ...(process.env.GIT_SSL_CAINFO
      ? { GIT_SSL_CAINFO: process.env.GIT_SSL_CAINFO }
      : {}),
    ...opts.env,
  };
  if (opts.token) {
    env.GIT_CONFIG_COUNT = '1';
    env.GIT_CONFIG_KEY_0 = 'http.extraHeader';
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${gitBasicAuth(opts.token)}`;
  }
  return env;
}

function hidden(opts: GitRunOptions): string[] {
  if (!opts.token) return [];
  return [
    opts.token,
    unpackGitToken(currentGitToken(opts.token)).access,
    gitBasicAuth(opts.token),
  ];
}

/** Runs git and returns stdout. Throws a `GitCommandError` (token redacted) on a non-zero exit. */
export function git(
  args: string[],
  opts: GitRunOptions & { binary: true },
): Promise<Buffer>;
export function git(args: string[], opts: GitRunOptions): Promise<string>;
export function git(
  args: string[],
  opts: GitRunOptions,
): Promise<string | Buffer> {
  const release = opts.token ? holdGitToken(opts.token) : () => {};
  return new Promise<string | Buffer>((resolve, reject) => {
    const child = spawn('git', args, {
      cwd: opts.cwd,
      env: gitEnv(opts),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => out.push(c));
    child.stderr.on('data', (c: Buffer) => err.push(c));
    child.on('error', (e) =>
      reject(new GitCommandError(`git ${args[0]} failed: ${e.message}`)),
    );
    child.on('close', (code) => {
      if (code === 0) {
        const buf = Buffer.concat(out);
        return resolve(opts.binary ? buf : buf.toString('utf8'));
      }
      const text = redact(
        Buffer.concat(err).toString('utf8').trim(),
        hidden(opts),
      ).slice(0, 2000);
      reject(new GitCommandError(`git ${args[0]} failed (${code}): ${text}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(opts.input ?? '');
  }).finally(release);
}

/** Like `git`, but resolves null instead of throwing. */
export async function tryGit(
  args: string[],
  opts: GitRunOptions,
): Promise<string | null> {
  try {
    return await git(args, opts);
  } catch {
    return null;
  }
}

/** True when `rev` names an object of the repo. */
export async function hasObject(cwd: string, rev: string): Promise<boolean> {
  return (await tryGit(['cat-file', '-e', rev], { cwd })) !== null;
}

/** True when `path` exists in `rev`'s tree (`git cat-file -e <rev>:<path>`). */
export async function hasPath(
  cwd: string,
  rev: string,
  path: string,
): Promise<boolean> {
  return hasObject(cwd, `${rev}:${path}`);
}

/** A repo with a work tree that is never checked out (`update-index` needs one). */
export async function initRepo(dir: string): Promise<void> {
  await new Promise<void>((resolve, reject) =>
    execFile('git', ['init', '--quiet', dir], { env: gitEnv() }, (e) =>
      e
        ? reject(new GitCommandError(`git init failed: ${e.message}`))
        : resolve(),
    ),
  );
}

/** The sha of `refs/heads/<branch>` on the remote, or null when it doesn't exist. */
export async function remoteBranchSha(
  cwd: string,
  url: string,
  branch: string,
  token: string,
): Promise<string | null> {
  const out = await git(['ls-remote', '--heads', url, `refs/heads/${branch}`], {
    cwd,
    token,
  });
  const line = out
    .split('\n')
    .find((l) => l.endsWith(`\trefs/heads/${branch}`));
  return line ? line.split('\t')[0]! : null;
}

/** Fetches `refs/heads/<branch>` into `refs/remotes/origin/<branch>`. */
export async function fetchBranch(
  cwd: string,
  url: string,
  branch: string,
  token: string,
): Promise<void> {
  await git(
    [
      'fetch',
      '--quiet',
      '--no-tags',
      url,
      `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
    ],
    { cwd, token },
  );
}

/** Fetches one commit by sha (when the branches didn't bring it). */
export async function fetchCommit(
  cwd: string,
  url: string,
  sha: string,
  token: string,
): Promise<void> {
  await git(['fetch', '--quiet', '--no-tags', url, sha], { cwd, token });
}

/** Fetches the bundle's `refs/heads/<branch>` into `refs/gx/bundle`. Returns its sha. */
export async function fetchBundle(
  cwd: string,
  bundleFile: string,
  branch: string,
): Promise<string> {
  await git(
    [
      'fetch',
      '--quiet',
      '--no-tags',
      bundleFile,
      `+refs/heads/${branch}:refs/gx/bundle`,
    ],
    { cwd },
  );
  return (await git(['rev-parse', 'refs/gx/bundle'], { cwd })).trim();
}

export interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  /** Blob size in bytes (0 for a submodule). */
  size: number;
  path: string;
}

/** Every entry of `rev`'s tree, recursively. */
export async function listTree(cwd: string, rev: string): Promise<TreeEntry[]> {
  const out = await git(['ls-tree', '-r', '-l', '-z', '--full-tree', rev], {
    cwd,
  });
  return out
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf('\t');
      const [mode, type, sha, size] = line.slice(0, tab).split(/\s+/);
      return {
        mode: mode!,
        type: type!,
        sha: sha!,
        size: Number(size) || 0,
        path: line.slice(tab + 1),
      };
    });
}

export async function readBlob(cwd: string, sha: string): Promise<Buffer> {
  return git(['cat-file', 'blob', sha], { cwd, binary: true });
}

/**
 * The tree of `rev` with `remove` paths deleted, or set back to `restore`'s version, built
 * in a temporary index. Returns the tree's sha.
 */
export async function writeFilteredTree(
  cwd: string,
  rev: string,
  indexFile: string,
  remove: string[],
  restore: TreeEntry[],
): Promise<string> {
  const env = { GIT_INDEX_FILE: indexFile };
  await git(['read-tree', rev], { cwd, env });
  if (remove.length > 0) {
    await git(['update-index', '--force-remove', '-z', '--stdin'], {
      cwd,
      env,
      input: remove.map((p) => `${p}\0`).join(''),
    });
  }
  if (restore.length > 0) {
    await git(['update-index', '--add', '-z', '--index-info'], {
      cwd,
      env,
      input: restore.map((e) => `${e.mode} ${e.sha}\t${e.path}\0`).join(''),
    });
  }
  return (await git(['write-tree'], { cwd, env })).trim();
}

export interface Identity {
  name: string;
  email: string;
}

/** One commit of `tree` on `parent`, with fixed author, committer and date (so a retry makes the same commit). */
export async function commitTree(
  cwd: string,
  input: {
    tree: string;
    parent: string;
    /** More parents after `parent` (a merge commit). */
    moreParents?: string[];
    message: string;
    author: Identity;
    committer: Identity;
    date: Date;
  },
): Promise<string> {
  const date = `${Math.floor(input.date.getTime() / 1000)} +0000`;
  const parents = [input.parent, ...(input.moreParents ?? [])].flatMap((p) => [
    '-p',
    p,
  ]);
  const out = await git(['commit-tree', input.tree, ...parents, '-F', '-'], {
    cwd,
    input: input.message,
    env: {
      GIT_AUTHOR_NAME: input.author.name,
      GIT_AUTHOR_EMAIL: input.author.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_NAME: input.committer.name,
      GIT_COMMITTER_EMAIL: input.committer.email,
      GIT_COMMITTER_DATE: date,
    },
  });
  return out.trim();
}

/** Pushes `sha` to `refs/heads/<branch>` only (never another ref, PRD 7.2). No force. */
export async function pushBranch(
  cwd: string,
  url: string,
  sha: string,
  branch: string,
  token: string,
): Promise<void> {
  await git(
    ['push', '--quiet', '--no-verify', url, `${sha}:refs/heads/${branch}`],
    { cwd, token },
  );
}

import { execFile } from 'node:child_process';
import { redact } from '@graph-execution-cloud/shared';

/** The identity of every commit the runner makes. */
export const GIT_NAME = 'gx Cloud';
export const GIT_EMAIL = 'bot@gx-cloud.invalid';
export const GIT_IDENTITY = [
  '-c',
  `user.name=${GIT_NAME}`,
  '-c',
  `user.email=${GIT_EMAIL}`,
  '-c',
  'commit.gpgsign=false',
];

/**
 * The same identity as environment variables, for programs that run git themselves (the engine
 * and its agents): the sandbox has no git config. Variables already set win.
 */
export function gitIdentityEnv(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of [
    ['GIT_AUTHOR_NAME', GIT_NAME],
    ['GIT_AUTHOR_EMAIL', GIT_EMAIL],
    ['GIT_COMMITTER_NAME', GIT_NAME],
    ['GIT_COMMITTER_EMAIL', GIT_EMAIL],
  ] as const) {
    if (!env[k]) out[k] = v;
  }
  return out;
}

export interface GitOptions {
  cwd?: string;
  /** Adds `Authorization: Bearer <run token>` for the gateway's git proxy. */
  network?: boolean;
  /** The run token. `main` takes `GX_RUN_TOKEN` out of `process.env`, so callers pass it. */
  token?: string;
  /** More values hidden from the error message. */
  secrets?: string[];
}

export class GitError extends Error {
  constructor(
    message: string,
    public readonly stderr: string,
  ) {
    super(message);
    this.name = 'GitError';
  }
}

/** Runs git and returns stdout. Throws a `GitError` (stderr redacted) on a non-zero exit. */
export function git(args: string[], opts: GitOptions = {}): Promise<string> {
  const token = opts.token ?? process.env.GX_RUN_TOKEN ?? '';
  const auth =
    opts.network && token
      ? ['-c', `http.extraHeader=Authorization: Bearer ${token}`]
      : [];
  const hidden = [token, ...(opts.secrets ?? [])];
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...GIT_IDENTITY, ...auth, ...args],
      {
        cwd: opts.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        maxBuffer: 64 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (!err) return resolve(stdout);
        const text = redact(String(stderr || err.message).trim(), hidden);
        reject(new GitError(`git ${args[0] ?? ''} failed: ${text}`, text));
      },
    );
  });
}

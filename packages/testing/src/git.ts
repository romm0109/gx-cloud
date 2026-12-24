import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** Environment that makes git ignore the machine's own config. */
export function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin:/usr/local/bin',
    HOME: process.env.HOME ?? '/tmp',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

const IDENTITY = [
  '-c',
  'user.name=Fake GitHub',
  '-c',
  'user.email=fake@github.test',
  '-c',
  'commit.gpgsign=false',
];

/** Runs git and returns stdout. Throws on a non-zero exit. */
export async function git(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string> } = {},
): Promise<string> {
  const { stdout } = await execFileAsync('git', [...IDENTITY, ...args], {
    cwd: opts.cwd,
    env: gitEnv(opts.env),
    maxBuffer: 64 * 1024 * 1024,
  });
  return stdout;
}

/** Like `git`, but returns null instead of throwing. */
export async function tryGit(
  args: string[],
  opts: { cwd?: string } = {},
): Promise<string | null> {
  try {
    return await git(args, opts);
  } catch {
    return null;
  }
}

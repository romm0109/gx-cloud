import { closeSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';

/**
 * The app lock (R4): a Codex subscription run's tester and demo agents share the main sandbox, so
 * only one of them may have the app up at a time. The lock is a file created with `O_EXCL`
 * (`wx`) that holds its owner's PID. A second taker waits while that PID lives, and takes the
 * lock over once it is dead (a crashed owner never frees it).
 *
 * The agents take it through the demo kit's `gx-app.mjs` (`start -- <command>` and `stop`), which
 * does the same in plain Node: there the PID is the app's own, so the lock frees itself when the
 * app exits.
 */

export const APP_LOCK_PATH = '/tmp/gx-app.lock';
/** How long a taker waits for the app lock by default. */
export const APP_LOCK_WAIT_MS = 10 * 60_000;
const POLL_MS = 500;

export interface AppLock {
  /** The PID the lock holds. */
  pid: number;
  /** Frees the lock, when it is still this holder's. */
  release(): void;
}

export class AppLockTimeout extends Error {
  constructor(
    readonly path: string,
    readonly holder: number | null,
    waitMs: number,
  ) {
    super(
      `The app lock ${path} is held by PID ${holder ?? 'unknown'}: waited ${Math.round(waitMs / 1000)} s`,
    );
    this.name = 'AppLockTimeout';
  }
}

/** Whether a process with this PID is alive (one we may not signal is alive too). */
export function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

/** The PID in the lock file, or null when there is none (or it isn't one). */
export function lockHolder(path = APP_LOCK_PATH): number | null {
  try {
    const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/** Creates the lock file holding `pid`; false when it exists. */
function tryCreate(path: string, pid: number): boolean {
  let fd: number;
  try {
    fd = openSync(path, 'wx', 0o644);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  try {
    writeSync(fd, `${pid}\n`);
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Takes the app lock for `pid` (this process by default). Waits, polling every 500 ms, while a
 * live process holds it, up to `waitMs` (then throws `AppLockTimeout`); a lock whose PID is dead,
 * or that holds no PID, is taken over.
 */
export async function acquireAppLock(
  path = APP_LOCK_PATH,
  opts: { waitMs?: number; pid?: number; pollMs?: number } = {},
): Promise<AppLock> {
  const pid = opts.pid ?? process.pid;
  const waitMs = opts.waitMs ?? APP_LOCK_WAIT_MS;
  const pollMs = opts.pollMs ?? POLL_MS;
  const start = Date.now();
  for (;;) {
    if (tryCreate(path, pid)) break;
    const holder = lockHolder(path);
    if (holder === null || !isAlive(holder)) {
      // Stale: its owner is gone. Only the file we read is removed, then we race to create it.
      if (lockHolder(path) === holder) rmSync(path, { force: true });
      continue;
    }
    if (Date.now() - start >= waitMs) throw new AppLockTimeout(path, holder, waitMs);
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return {
    pid,
    release: () => {
      if (lockHolder(path) === pid) rmSync(path, { force: true });
    },
  };
}

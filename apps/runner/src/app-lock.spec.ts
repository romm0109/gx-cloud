import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { acquireAppLock, AppLockTimeout, isAlive, lockHolder } from './app-lock.js';
import { tempDir } from './test/helpers.js';

const tmp = tempDir('gx-app-lock-');
afterAll(() => tmp.cleanup());

let n = 0;
/** A lock path of its own per test: never the sandbox's real `/tmp/gx-app.lock`. */
const lockPath = () => join(tmp.dir, `app-${++n}.lock`);

/** The PID of a process that already exited. */
async function deadPid(): Promise<number> {
  const child = spawn('true');
  await new Promise((r) => child.once('exit', r));
  return child.pid!;
}

const settled = async (p: Promise<unknown>, ms: number) => {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  await new Promise((r) => setTimeout(r, ms));
  return done;
};

describe('acquireAppLock', () => {
  it('holds the PID; a second taker waits until the first releases', async () => {
    const path = lockPath();
    const first = await acquireAppLock(path, { pollMs: 50 });
    expect(lockHolder(path)).toBe(process.pid);
    const second = acquireAppLock(path, { pollMs: 50 });
    expect(await settled(second, 300)).toBe(false);
    first.release();
    const lock = await second;
    expect(lockHolder(path)).toBe(process.pid);
    lock.release();
    expect(existsSync(path)).toBe(false);
  });

  it('takes over a stale lock whose PID is dead', async () => {
    const path = lockPath();
    const dead = await deadPid();
    expect(isAlive(dead)).toBe(false);
    writeFileSync(path, `${dead}\n`);
    const lock = await acquireAppLock(path, { waitMs: 1000, pollMs: 50 });
    expect(lockHolder(path)).toBe(process.pid);
    lock.release();
  });

  it('gives up after waitMs while a live process holds it', async () => {
    const path = lockPath();
    const first = await acquireAppLock(path);
    await expect(acquireAppLock(path, { waitMs: 200, pollMs: 50 })).rejects.toBeInstanceOf(
      AppLockTimeout,
    );
    first.release();
  });

  it('a release by someone who no longer holds the lock frees nothing', async () => {
    const path = lockPath();
    const lock = await acquireAppLock(path);
    writeFileSync(path, `${process.ppid}\n`);
    lock.release();
    expect(lockHolder(path)).toBe(process.ppid);
  });
});

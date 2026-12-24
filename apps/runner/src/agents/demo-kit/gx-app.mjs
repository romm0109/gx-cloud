#!/usr/bin/env node
// gx-app: starts and stops the app for an agent (the demo agent, the joint tester and fixer), one
// agent at a time. In a Codex subscription run they all share one sandbox, so the app is started
// only under the app lock and stopped only by the process group it started; nothing is ever
// killed by port or by name. The runner copies this file into the agent's work folder.
//
//   node gx-app.mjs start [--log <file>] [--wait <seconds>] -- <command...>
//   node gx-app.mjs stop
//
// `start` takes the lock (`/tmp/gx-app.lock`, `GX_APP_LOCK` overrides it): a file created with
// O_EXCL that holds a PID. It waits while a live process holds it (10 minutes by default) and
// takes it over when that process is dead. It then runs `bash -lc <command>` in its own process
// group, with its output in `app.log` next to this file, records `{ pid, pgid }` in `.gx-app.json`
// next to this file (the same folder whatever the current one is), and exits, leaving the app
// running. The lock then holds the app's PID, so it frees itself when the app exits. Starting a
// second app (another repository's) while this folder holds the lock adds it to the same record.
//
// `stop` sends SIGTERM to each recorded group, SIGKILL after 5 seconds to any that is left, frees
// the lock and removes `.gx-app.json`. Plain Node, no dependencies.

import { spawn } from 'node:child_process';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const LOCK = process.env.GX_APP_LOCK || '/tmp/gx-app.lock';
const STATE = join(HERE, '.gx-app.json');
const POLL_MS = 500;
const DEFAULT_WAIT_S = 600;
const TERM_GRACE_MS = 5000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fail(message) {
  process.stderr.write(`gx-app: ${message}\n`);
  process.exit(1);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

function groupAlive(pgid) {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return err.code !== 'ESRCH';
  }
}

function holder() {
  try {
    const pid = Number.parseInt(readFileSync(LOCK, 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

function readState() {
  try {
    const s = JSON.parse(readFileSync(STATE, 'utf8'));
    return Array.isArray(s.apps) ? s : { apps: [] };
  } catch {
    return { apps: [] };
  }
}

function writeLock(pid, exclusive) {
  const fd = openSync(LOCK, exclusive ? 'wx' : 'w', 0o644);
  try {
    writeSync(fd, `${pid}\n`);
  } finally {
    closeSync(fd);
  }
}

/** Takes the lock; returns false when this folder holds it already (a second app of ours). */
async function acquire(waitMs) {
  const ours = new Set(readState().apps.map((a) => a.pid));
  const start = Date.now();
  let told = false;
  for (;;) {
    try {
      writeLock(process.pid, true);
      return true;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
    const pid = holder();
    if (pid !== null && ours.has(pid) && isAlive(pid)) return false;
    if (pid === null || !isAlive(pid)) {
      // Stale: its owner is gone.
      if (holder() === pid) rmSync(LOCK, { force: true });
      continue;
    }
    if (Date.now() - start >= waitMs)
      fail(`another agent's app (PID ${pid}) still holds ${LOCK} after ${Math.round(waitMs / 1000)} s`);
    if (!told) {
      process.stderr.write(`gx-app: waiting for another agent's app (PID ${pid}) to stop\n`);
      told = true;
    }
    await sleep(POLL_MS);
  }
}

async function start(args) {
  const sep = args.indexOf('--');
  if (sep === -1 || sep === args.length - 1) fail('usage: gx-app.mjs start [--log <file>] [--wait <seconds>] -- <command...>');
  const opts = args.slice(0, sep);
  const command = args.slice(sep + 1).join(' ');
  let log = join(HERE, 'app.log');
  let waitS = DEFAULT_WAIT_S;
  for (let i = 0; i < opts.length; i++) {
    if (opts[i] === '--log') log = resolve(opts[++i]);
    else if (opts[i] === '--wait') waitS = Number(opts[++i]);
    else fail(`unknown option ${opts[i]}`);
  }
  if (!Number.isFinite(waitS) || waitS < 0) fail('--wait takes a number of seconds');
  const fresh = await acquire(waitS * 1000);
  const out = openSync(log, 'a');
  let child;
  try {
    child = spawn('bash', ['-lc', command], {
      detached: true,
      stdio: ['ignore', out, out],
      cwd: process.cwd(),
      env: process.env,
    });
  } catch (err) {
    if (fresh) rmSync(LOCK, { force: true });
    fail(`couldn't start \`${command}\`: ${err.message}`);
  }
  closeSync(out);
  const pid = child.pid;
  if (!pid) {
    if (fresh) rmSync(LOCK, { force: true });
    fail(`couldn't start \`${command}\``);
  }
  // The lock holds the app's PID: it frees itself when the app exits.
  if (fresh) writeLock(pid, false);
  const state = readState();
  state.apps.push({ pid, pgid: pid, command, log, cwd: process.cwd() });
  writeFileSync(STATE, `${JSON.stringify(state, null, 2)}\n`);
  child.unref();
  process.stdout.write(`gx-app: started \`${command}\` (PID ${pid}), output in ${log}\n`);
  process.exit(0);
}

async function stop() {
  const state = readState();
  if (!existsSync(STATE) || state.apps.length === 0) {
    process.stdout.write('gx-app: no app was started from here\n');
  }
  for (const app of state.apps) {
    try {
      process.kill(-app.pgid, 'SIGTERM');
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
    }
  }
  const deadline = Date.now() + TERM_GRACE_MS;
  while (state.apps.some((a) => groupAlive(a.pgid)) && Date.now() < deadline) await sleep(100);
  for (const app of state.apps) {
    if (!groupAlive(app.pgid)) continue;
    try {
      process.kill(-app.pgid, 'SIGKILL');
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
    }
  }
  const pid = holder();
  if (pid !== null && state.apps.some((a) => a.pid === pid)) rmSync(LOCK, { force: true });
  rmSync(STATE, { force: true });
  for (const app of state.apps) process.stdout.write(`gx-app: stopped \`${app.command}\` (PID ${app.pid})\n`);
  process.exit(0);
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === 'start') await start(rest);
else if (cmd === 'stop') await stop();
else fail('usage: gx-app.mjs start [--log <file>] [--wait <seconds>] -- <command...> | gx-app.mjs stop');

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

/**
 * A scriptable fake `codex` binary (tests only), the Codex counterpart of `fake-claude.ts`. Unlike
 * that one it is a real executable: put `binDir` first on `PATH` and anything that spawns `codex`
 * (our agents, the API key login, the device sign-in in a pty) runs it. It records every call's
 * argv, env, cwd and stdin, and answers from a script:
 *
 * - `codex exec … --output-last-message <file> -`: the next `exec` reply. A string is written to
 *   the file (and echoed as JSONL events on stdout), then it exits 0.
 * - `codex login --with-api-key`: reads the key from stdin (recorded), then the next `login` reply
 *   (default: exit 0).
 * - `codex login --device-auth`: prints the device link and a user code, then the next
 *   `deviceAuth` reply decides when (after `delayMs`, or once `waitForFile` exists) and how
 *   (`exit`, default 0) it ends.
 */

export type FakeCodexExecReply =
  | string
  | {
      /** Written to the `--output-last-message` file (none when unset). */
      text?: string;
      exit?: number;
      stderr?: string;
      /** Extra stdout (JSONL events). */
      stdout?: string;
      /** Never exits (until killed). */
      hang?: boolean;
    };

export interface FakeCodexLoginReply {
  exit?: number;
  stderr?: string;
}

export interface FakeCodexDeviceAuthReply {
  exit?: number;
  url?: string;
  userCode?: string;
  /** Waits this long after printing the code before exiting. */
  delayMs?: number;
  /** Waits until this file exists before exiting. */
  waitForFile?: string;
}

export interface FakeCodexScript {
  exec: FakeCodexExecReply[];
  login: FakeCodexLoginReply[];
  deviceAuth: FakeCodexDeviceAuthReply[];
}

export interface FakeCodexCall {
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  stdin: string;
}

export const FAKE_CODEX_DEVICE_URL = 'https://auth.openai.com/codex/device';
export const FAKE_CODEX_USER_CODE = 'ABCD-1234';

/** The fake binary. `STATE` is baked in: the agents' env filter drops any variable we'd set. */
const binary = (state: string) => `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const STATE = ${JSON.stringify(state)};
const argv = process.argv.slice(2);

function locked(fn) {
  const lock = path.join(STATE, 'lock');
  for (let i = 0; ; i++) {
    try { fs.mkdirSync(lock); break; } catch {
      if (i > 2000) throw new Error('fake codex: script lock stuck');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  try { return fn(); } finally { fs.rmdirSync(lock); }
}
function take(kind) {
  return locked(() => {
    const file = path.join(STATE, 'script.json');
    const script = JSON.parse(fs.readFileSync(file, 'utf8'));
    const next = (script[kind] || []).shift();
    fs.writeFileSync(file, JSON.stringify(script));
    return next;
  });
}
function record(stdin) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  locked(() => fs.appendFileSync(path.join(STATE, 'calls.jsonl'),
    JSON.stringify({ argv, env, cwd: process.cwd(), stdin }) + '\\n'));
}
const readStdin = () => { try { return fs.readFileSync(0, 'utf8'); } catch { return ''; } };
const out = (s) => process.stdout.write(s);
const done = (code) => process.stdout.write('', () => process.exit(code));

if (argv[0] === '--version') {
  record('');
  out('codex-cli 0.0.0-fake\\n');
  done(0);
} else if (argv[0] === 'exec') {
  const stdin = argv[argv.length - 1] === '-' ? readStdin() : '';
  record(stdin);
  let reply = take('exec');
  if (reply === undefined) reply = { exit: 1, stderr: 'fake codex: no scripted exec reply left' };
  if (typeof reply === 'string') reply = { text: reply, exit: 0 };
  if (reply.hang) {
    setInterval(() => {}, 60000);
  } else {
    const i = argv.indexOf('--output-last-message');
    const file = i >= 0 ? argv[i + 1] : null;
    out(JSON.stringify({ type: 'thread.started', thread_id: 'fake-thread' }) + '\\n');
    out(JSON.stringify({ type: 'turn.started' }) + '\\n');
    if (reply.text !== undefined) {
      if (file) fs.writeFileSync(file, reply.text);
      out(JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: reply.text } }) + '\\n');
    }
    if (reply.stdout) out(reply.stdout);
    if ((reply.exit || 0) === 0)
      out(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');
    if (reply.stderr) process.stderr.write(reply.stderr);
    done(reply.exit || 0);
  }
} else if (argv[0] === 'login' && argv.includes('--with-api-key')) {
  record(readStdin());
  const reply = take('login') || {};
  if (reply.stderr) process.stderr.write(reply.stderr);
  if (!reply.exit) out('Successfully logged in\\n');
  done(reply.exit || 0);
} else if (argv[0] === 'login' && argv.includes('--device-auth')) {
  record('');
  const reply = take('deviceAuth') || {};
  out('Welcome to Codex\\n\\nFollow these steps to sign in with ChatGPT using device code authorization:\\n\\n');
  out('1. Open this link in your browser and sign in to your account\\n   ' + (reply.url || ${JSON.stringify(FAKE_CODEX_DEVICE_URL)}) + '\\n\\n');
  out('2. Enter this one-time code (expires in 15 minutes)\\n   ' + (reply.userCode || ${JSON.stringify(FAKE_CODEX_USER_CODE)}) + '\\n\\n');
  const finish = () => {
    if (!reply.exit) out('Successfully logged in\\n');
    else process.stderr.write('Error logging in with device code\\n');
    done(reply.exit || 0);
  };
  if (reply.waitForFile) {
    const t = setInterval(() => { if (fs.existsSync(reply.waitForFile)) { clearInterval(t); finish(); } }, 50);
  } else setTimeout(finish, reply.delayMs || 0);
} else {
  record('');
  process.stderr.write('fake codex: unknown command ' + argv.join(' ') + '\\n');
  done(2);
}
`;

export function fakeCodex() {
  const dir = mkdtempSync(join(tmpdir(), 'gx-fake-codex-'));
  const binDir = join(dir, 'bin');
  const state = join(dir, 'state');
  mkdirSync(binDir);
  mkdirSync(state);
  const scriptFile = join(state, 'script.json');
  const callsFile = join(state, 'calls.jsonl');
  const read = (): FakeCodexScript =>
    JSON.parse(readFileSync(scriptFile, 'utf8')) as FakeCodexScript;
  const write = (s: FakeCodexScript) =>
    writeFileSync(scriptFile, JSON.stringify(s));
  write({ exec: [], login: [], deviceAuth: [] });
  const bin = join(binDir, 'codex');
  writeFileSync(bin, binary(state));
  chmodSync(bin, 0o755);

  const calls = (): FakeCodexCall[] =>
    existsSync(callsFile)
      ? readFileSync(callsFile, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((l) => JSON.parse(l) as FakeCodexCall)
      : [];
  let savedPath: string | undefined;
  return {
    dir,
    binDir,
    /** `PATH` with the fake first. */
    path: `${binDir}${delimiter}${process.env.PATH ?? ''}`,
    /** Queues `codex exec` replies. */
    reply(...replies: FakeCodexExecReply[]) {
      const s = read();
      s.exec.push(...replies);
      write(s);
    },
    /** Queues `codex login --with-api-key` replies. */
    login(...replies: FakeCodexLoginReply[]) {
      const s = read();
      s.login.push(...replies);
      write(s);
    },
    /** Queues `codex login --device-auth` replies. */
    deviceAuth(...replies: FakeCodexDeviceAuthReply[]) {
      const s = read();
      s.deviceAuth.push(...replies);
      write(s);
    },
    calls,
    execCalls: () => calls().filter((c) => c.argv[0] === 'exec'),
    loginCalls: () => calls().filter((c) => c.argv[0] === 'login'),
    /** Puts the fake first on `process.env.PATH` (undone by `cleanup`). */
    install() {
      savedPath ??= process.env.PATH;
      process.env.PATH = `${binDir}${delimiter}${savedPath ?? ''}`;
    },
    cleanup() {
      if (savedPath !== undefined) process.env.PATH = savedPath;
      savedPath = undefined;
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type FakeCodex = ReturnType<typeof fakeCodex>;

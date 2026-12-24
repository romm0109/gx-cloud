import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDb, type Db } from '@graph-execution-cloud/db';
import {
  startFakeAnthropic,
  startFakeGitHub,
  startFakeOpenAI,
  type FakeAnthropic,
  type FakeGitHub,
  type FakeOpenAI,
} from '@graph-execution-cloud/testing';
import { TEMPLATE_DB } from './global-setup.js';
import { freePort } from './ports.js';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
const SERVER_DIR = join(REPO_ROOT, 'apps/server');
const CLIENT_DIR = join(REPO_ROOT, 'apps/client');

/** The repos every stack's fake GitHub holds, each a small Node project whose scripts pass. */
export const SEEDED_REPOS = ['acme/api', 'acme/web'] as const;

export interface RestartOptions {
  /** How long the server is "down" on the test clock: the new server's clock starts this much later. */
  downMs?: number;
  /** `SIGTERM` is a deploy; `SIGKILL` a hard kill. */
  signal?: NodeJS.Signals;
  /** Extra environment for the new server (e.g. `GX_MIGRATIONS_DIR`). */
  env?: Record<string, string>;
  /** Runs while the server is down, before the new one starts (e.g. to wait for a runner to notice). */
  whileDown?: () => Promise<void>;
}

export interface StackDirs {
  root: string;
  outbox: string;
  storage: string;
  sandboxes: string;
  fakeSignIn: string;
  serverLog: string;
  viteLog: string;
}

export interface Stack {
  /** The dashboard (Vite), which proxies `/api` to the server. */
  baseURL: string;
  /** The server itself (API, `/_gx/*`, `/mcp`, `/health`). */
  apiURL: string;
  db: Db;
  github: FakeGitHub;
  anthropic: FakeAnthropic;
  openai: FakeOpenAI;
  dirs: StackDirs;
  /** The test clock's time in epoch ms, as last read from the server (the fakes use it). */
  now(): number;
  /** Reads the server's clock (`GET /_gx/clock`) and remembers its offset from real time. */
  syncClock(): Promise<Date>;
  /** Stops the server only and starts a new one on the same database, ports and folders. */
  restart(opts?: RestartOptions): Promise<void>;
  /** Where the server's and each sandbox's logs are (printed when a test fails). */
  logHints(): string;
  stop(): Promise<void>;
}

export async function waitFor(
  what: string,
  check: () => Promise<boolean>,
  timeoutMs: number,
  failed?: () => string | null,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const reason = failed?.();
    if (reason) throw new Error(`${what}: ${reason}`);
    if (await check().catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`${what}: not ready after ${timeoutMs} ms`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

const answers = (url: string) => async () => (await fetch(url)).ok;

function nodeProject(name: string): Record<string, string> {
  return {
    'README.md': `# ${name}\n\nA small project served by the fake GitHub.\n`,
    'package.json': `${JSON.stringify(
      {
        name,
        version: '0.0.1',
        private: true,
        scripts: { build: 'echo ok', lint: 'echo ok', test: 'echo ok' },
      },
      null,
      2,
    )}\n`,
    'src/index.js': `export const name = ${JSON.stringify(name)};\n`,
  };
}

/** The runner processes (`meta.json` pids) of every local sandbox under `root`. */
function runnerPids(root: string): number[] {
  if (!existsSync(root)) return [];
  const pids: number[] = [];
  for (const entry of readdirSync(root)) {
    try {
      const meta = JSON.parse(readFileSync(join(root, entry, 'meta.json'), 'utf8')) as {
        pid?: number;
      };
      if (meta.pid) pids.push(meta.pid);
    } catch {
      /* not a sandbox folder */
    }
  }
  return pids;
}

export function killGroup(pid: number, signal: NodeJS.Signals = 'SIGKILL'): void {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, signal);
      return;
    } catch {
      /* gone, or not a group leader */
    }
  }
}

/**
 * A whole fake-tier stack: a database copied from the migrated template, fake GitHub, Anthropic
 * and OpenAI (in this process), the server as a child process (`apps/server/src/dev-e2e.ts`, role
 * `all`, local sandboxes, fake engine) and Vite for the dashboard.
 */
export async function startStack(): Promise<Stack> {
  const pgBase = process.env.GX_E2E_PG_URL;
  if (!pgBase) throw new Error('GX_E2E_PG_URL is unset: the global setup didn’t run (is GX_E2E=1?)');

  const root = mkdtempSync(join(tmpdir(), 'gx-e2e-'));
  chmodSync(root, 0o755);
  const dirs: StackDirs = {
    root,
    outbox: join(root, 'outbox.jsonl'),
    storage: join(root, 'storage'),
    sandboxes: join(root, 'sandboxes'),
    fakeSignIn: join(root, 'fake-sign-in'),
    serverLog: join(root, 'server.log'),
    viteLog: join(root, 'vite.log'),
  };
  for (const d of [dirs.storage, dirs.sandboxes, dirs.fakeSignIn]) mkdirSync(d, { recursive: true });

  const cleanups: Array<() => Promise<void> | void> = [];
  const keep = process.env.GX_E2E_KEEP === '1';
  let offsetMs = 0;
  const now = () => Date.now() + offsetMs;

  try {
    // The database: a copy of the template.
    const dbName = `gx_e2e_${randomBytes(6).toString('hex')}`;
    const admin = createDb(`${pgBase}/postgres`, { max: 1 }).pool;
    try {
      await admin.query(`CREATE DATABASE "${dbName}" TEMPLATE "${TEMPLATE_DB}"`);
    } finally {
      await admin.end();
    }
    const databaseUrl = `${pgBase}/${dbName}`;
    const { db, pool } = createDb(databaseUrl, { max: 4 });
    cleanups.push(() => pool.end());

    // The fakes, on the test clock.
    const clientId = 'gx-e2e-client-id';
    const clientSecret = 'gx-e2e-client-secret';
    const github = await startFakeGitHub({ clientId, clientSecret, now });
    cleanups.push(() => github.close());
    github.addOrg({ login: 'acme' });
    for (const fullName of SEEDED_REPOS) {
      const [owner, name] = fullName.split('/') as [string, string];
      await github.addRepo({ owner, name, access: {}, files: nodeProject(name) });
    }
    const anthropic = await startFakeAnthropic({ now });
    cleanups.push(() => anthropic.close());
    const openai = await startFakeOpenAI({ now });
    cleanups.push(() => openai.close());

    const [apiPort, egressPort, proxyPort, vitePort] = [
      await freePort(),
      await freePort(),
      await freePort(),
      await freePort(),
    ];
    const apiURL = `http://127.0.0.1:${apiPort}`;
    const baseURL = `http://127.0.0.1:${vitePort}`;

    const serverEnv: Record<string, string> = {
      ...(process.env as Record<string, string>),
      GX_E2E_DIR: root,
      DATABASE_URL: databaseUrl,
      ROLE: 'all',
      SANDBOX_PROVIDER: 'local',
      ENGINE: 'fake',
      GITHUB_MODE: 'fake',
      FEATURE_CODEX: 'true',
      GITHUB_CLIENT_ID: clientId,
      GITHUB_CLIENT_SECRET: clientSecret,
      GITHUB_API_URL: github.apiUrl,
      GITHUB_WEB_URL: github.webUrl,
      ANTHROPIC_API_URL: anthropic.url,
      OPENAI_API_URL: openai.url,
      PORT: String(apiPort),
      EGRESS_PORT: String(egressPort),
      EGRESS_PROXY_PORT: String(proxyPort),
      EGRESS_PUBLIC_URL: `http://127.0.0.1:${egressPort}`,
      PUBLIC_API_URL: apiURL,
      APP_URL: baseURL,
      EMAIL_OUTBOX_FILE: dirs.outbox,
      STORAGE_DIR: dirs.storage,
      SANDBOX_ROOT: dirs.sandboxes,
      FAKE_SIGN_IN_DIR: dirs.fakeSignIn,
      // The client's address comes from `fly-client-ip`: each test's browser sends its own
      // (`gate.ts`), so the per-address limits count per test, not per stack.
      TRUST_PROXY: 'fly',
      // And the per-IP limits are off (5 signups an hour would still refuse a test that signs up
      // several users).
      RATE_LIMITS: 'false',
      // Logs go to stdout only: `server.log`.
      LOG_DIR: '',
    };

    let server: ChildProcess | null = null;
    let serverExit: string | null = null;
    const startServer = async (extra: Record<string, string>) => {
      const log = openSync(dirs.serverLog, 'a');
      serverExit = null;
      try {
        const child = spawn(
          process.execPath,
          ['--conditions=@graph-execution-cloud/source', '--import', 'tsx', 'src/dev-e2e.ts'],
          {
            cwd: SERVER_DIR,
            env: { ...serverEnv, ...extra },
            stdio: ['ignore', log, log],
          },
        );
        child.on('exit', (code, signal) => {
          serverExit = `the server exited (${signal ?? code}); see ${dirs.serverLog}`;
        });
        server = child;
      } finally {
        closeSync(log);
      }
      await waitFor('server', answers(`${apiURL}/health`), 120_000, () => serverExit);
    };

    const stopServer = async (signal: NodeJS.Signals) => {
      const child = server;
      server = null;
      if (!child || child.exitCode !== null || child.signalCode !== null) return;
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      child.kill(signal);
      const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      await exited;
      clearTimeout(timer);
    };

    const syncClock = async (): Promise<Date> => {
      const res = await fetch(`${apiURL}/_gx/clock`);
      if (!res.ok) throw new Error(`GET /_gx/clock: ${res.status}`);
      const at = new Date(((await res.json()) as { now: string }).now);
      offsetMs = at.getTime() - Date.now();
      return at;
    };

    cleanups.push(() => stopServer('SIGTERM'));
    await startServer({});
    await syncClock();

    // Vite, detached so its whole group (esbuild included) can be stopped.
    const require = createRequire(join(CLIENT_DIR, 'package.json'));
    const viteBin = resolve(require.resolve('vite/package.json'), '..', 'bin/vite.js');
    const viteOut = openSync(dirs.viteLog, 'a');
    let viteExit: string | null = null;
    const vite = spawn(
      process.execPath,
      [viteBin, '--port', String(vitePort), '--strictPort', '--host', '127.0.0.1'],
      {
        cwd: CLIENT_DIR,
        env: { ...(process.env as Record<string, string>), GX_DEV_API_URL: apiURL },
        stdio: ['ignore', viteOut, viteOut],
        detached: true,
      },
    );
    closeSync(viteOut);
    vite.on('exit', (code, signal) => {
      viteExit = `Vite exited (${signal ?? code}); see ${dirs.viteLog}`;
    });
    cleanups.push(() => {
      if (vite.pid && !viteExit) killGroup(vite.pid);
    });
    await waitFor('Vite', answers(baseURL), 120_000, () => viteExit);

    const logHints = () => {
      const lines = [`server log: ${dirs.serverLog}`];
      if (existsSync(dirs.sandboxes))
        for (const entry of readdirSync(dirs.sandboxes).sort())
          lines.push(`runner log: ${join(dirs.sandboxes, entry, 'runner.log')}`);
      return lines.join('\n');
    };

    let stopped = false;
    return {
      baseURL,
      apiURL,
      db,
      github,
      anthropic,
      openai,
      dirs,
      now,
      syncClock,
      logHints,
      async restart({ downMs = 0, signal = 'SIGTERM', env = {}, whileDown } = {}) {
        const before = await syncClock();
        await stopServer(signal);
        // The server comes back even when `whileDown` throws: later tests share the stack.
        let failure: unknown = null;
        await whileDown?.().catch((err: unknown) => {
          failure = err;
        });
        await startServer({
          ...env,
          GX_CLOCK_START: new Date(before.getTime() + downMs).toISOString(),
        });
        await syncClock();
        if (failure) throw failure;
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        if (keep) {
          console.log(
            [
              'GX_E2E_KEEP: the stack is left running.',
              `  dashboard: ${baseURL}`,
              `  API:       ${apiURL}`,
              `  GitHub:    ${github.url}`,
              `  folder:    ${root}`,
            ].join('\n'),
          );
          return;
        }
        for (const c of cleanups.reverse()) await Promise.resolve(c()).catch(() => {});
        for (const pid of runnerPids(dirs.sandboxes)) killGroup(pid);
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (err) {
    for (const c of cleanups.reverse()) await Promise.resolve(c()).catch(() => {});
    for (const pid of runnerPids(dirs.sandboxes)) killGroup(pid);
    if (!keep) rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

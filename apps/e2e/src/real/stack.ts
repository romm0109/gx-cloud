import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createDb, githubConnections, runs, users, type Db } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import { TEMPLATE_DB } from '../global-setup.js';
import { freePort } from '../ports.js';
import { killGroup, REPO_ROOT, waitFor } from '../stack.js';
import { realEnv } from './env.js';

const SERVER_DIR = join(REPO_ROOT, 'apps/server');
const CLIENT_DIR = join(REPO_ROOT, 'apps/client');

export interface RealStackDirs {
  root: string;
  outbox: string;
  storage: string;
  sandboxes: string;
  serverLog: string;
  viteLog: string;
}

export interface RealStack {
  /** The dashboard (Vite), which proxies `/api` to the server. */
  baseURL: string;
  /** The server itself, on the fixed port the GitHub OAuth app's callback URL names. */
  apiURL: string;
  db: Db;
  dirs: RealStackDirs;
  /** The GitHub token of the user with this email, decrypted from `github_connections`. */
  githubToken(userEmail: string): Promise<string>;
  /** Where the server's and the sandboxes' logs are (printed when a test fails). */
  logHints(): string;
  stop(): Promise<void>;
}

/** The variables that point the server at fakes: removed, so it talks to the real services. */
const FAKE_URL_VARS = ['GITHUB_API_URL', 'GITHUB_WEB_URL', 'ANTHROPIC_API_URL', 'OPENAI_API_URL'];

const answers = (url: string) => async () => (await fetch(url)).ok;

/** AES-256-GCM, `iv (12) | tag (16) | data`, as `apps/server/src/lib/crypto.ts`. */
function decrypt(ciphertext: Buffer, key: Buffer): string {
  const iv = ciphertext.subarray(0, 12);
  const tag = ciphertext.subarray(12, 28);
  const data = ciphertext.subarray(28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}

const docker = (args: string[]) =>
  new Promise<string>((ok, fail) =>
    execFile('docker', args, (err, stdout) => (err ? fail(err) : ok(String(stdout)))),
  );

/** Removes the containers of this stack's runs (labelled `gx_run_id=<run uuid>` by the server). */
async function removeContainers(db: Db): Promise<void> {
  const rows = await db.select({ id: runs.id }).from(runs);
  for (const { id } of rows) {
    const ids = (await docker(['ps', '-aq', '--filter', `label=gx_run_id=${id}`]).catch(() => ''))
      .split('\n')
      .filter(Boolean);
    if (ids.length) await docker(['rm', '-f', ...ids]).catch(() => '');
  }
}

/**
 * A real-tier stack: a database copied from the migrated template, the server as a child process
 * (`apps/server/src/dev-e2e.ts`, role `all`, Docker sandboxes, the real engine and real GitHub)
 * and Vite for the dashboard. No fakes and no test clock.
 */
export async function startRealStack(): Promise<RealStack> {
  const env = realEnv();
  const pgBase = process.env.GX_E2E_PG_URL;
  if (!pgBase) throw new Error('GX_E2E_PG_URL is unset: the global setup didn’t run (is GX_E2E=1?)');

  const root = mkdtempSync(join(tmpdir(), 'gx-e2e-real-'));
  chmodSync(root, 0o755);
  const dirs: RealStackDirs = {
    root,
    outbox: join(root, 'outbox.jsonl'),
    storage: join(root, 'storage'),
    sandboxes: join(root, 'sandboxes'),
    serverLog: join(root, 'server.log'),
    viteLog: join(root, 'vite.log'),
  };
  for (const d of [dirs.storage, dirs.sandboxes]) mkdirSync(d, { recursive: true });

  // The master key: the server encrypts the GitHub token with it, cleanup decrypts it.
  const masterKey = randomBytes(32);
  const cleanups: Array<() => Promise<void> | void> = [];
  const keep = process.env.GX_E2E_KEEP === '1';

  try {
    const dbName = `gx_e2e_real_${randomBytes(6).toString('hex')}`;
    const admin = createDb(`${pgBase}/postgres`, { max: 1 }).pool;
    try {
      await admin.query(`CREATE DATABASE "${dbName}" TEMPLATE "${TEMPLATE_DB}"`);
    } finally {
      await admin.end();
    }
    const databaseUrl = `${pgBase}/${dbName}`;
    const { db, pool } = createDb(databaseUrl, { max: 4 });
    cleanups.push(() => pool.end());

    const [egressPort, proxyPort, vitePort] = [await freePort(), await freePort(), await freePort()];
    const apiURL = `http://127.0.0.1:${env.apiPort}`;
    const baseURL = `http://127.0.0.1:${vitePort}`;

    const inherited = { ...(process.env as Record<string, string>) };
    for (const name of FAKE_URL_VARS) delete inherited[name];
    const serverEnv: Record<string, string> = {
      ...inherited,
      GX_E2E_DIR: root,
      DATABASE_URL: databaseUrl,
      ROLE: 'all',
      SANDBOX_PROVIDER: 'docker',
      ENGINE: 'real',
      GITHUB_MODE: 'real',
      GITHUB_CLIENT_ID: env.githubClientId,
      GITHUB_CLIENT_SECRET: env.githubClientSecret,
      MASTER_KEYS: JSON.stringify({ 1: masterKey.toString('base64') }),
      PORT: String(env.apiPort),
      EGRESS_PORT: String(egressPort),
      EGRESS_PROXY_PORT: String(proxyPort),
      EGRESS_PUBLIC_URL: `http://127.0.0.1:${egressPort}`,
      PUBLIC_API_URL: apiURL,
      APP_URL: baseURL,
      EMAIL_OUTBOX_FILE: dirs.outbox,
      STORAGE_DIR: dirs.storage,
      SANDBOX_ROOT: dirs.sandboxes,
      RATE_LIMITS: 'false',
      LOG_DIR: '',
    };

    // The fixed port must be free: a stack left over (GX_E2E_KEEP) would answer instead.
    if (await answers(`${apiURL}/health`)().catch(() => false))
      throw new Error(`Something already answers on ${apiURL} (a stack left by GX_E2E_KEEP=1?)`);

    let serverExit: string | null = null;
    const log = openSync(dirs.serverLog, 'a');
    let server: ChildProcess;
    try {
      server = spawn(
        process.execPath,
        ['--conditions=@graph-execution-cloud/source', '--import', 'tsx', 'src/dev-e2e.ts'],
        { cwd: SERVER_DIR, env: serverEnv, stdio: ['ignore', log, log] },
      );
    } finally {
      closeSync(log);
    }
    server.on('exit', (code, signal) => {
      serverExit = `the server exited (${signal ?? code}); see ${dirs.serverLog}`;
    });
    // Runs after the server has stopped (cleanups run in reverse).
    cleanups.push(() => removeContainers(db).catch(() => {}));
    cleanups.push(async () => {
      if (server.exitCode !== null || server.signalCode !== null) return;
      const exited = new Promise<void>((r) => server.once('exit', () => r()));
      server.kill('SIGTERM');
      const timer = setTimeout(() => server.kill('SIGKILL'), 30_000);
      await exited;
      clearTimeout(timer);
    });
    await waitFor('server', answers(`${apiURL}/health`), 120_000, () => serverExit);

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
          lines.push(`sandbox log: ${join(dirs.sandboxes, entry)}`);
      lines.push('live sandboxes: docker ps --filter label=gx_run_id (then docker logs <name>)');
      return lines.join('\n');
    };

    let stopped = false;
    return {
      baseURL,
      apiURL,
      db,
      dirs,
      logHints,
      async githubToken(userEmail) {
        const [row] = await db
          .select({ ciphertext: githubConnections.ciphertext, version: githubConnections.encryptionKeyVersion })
          .from(githubConnections)
          .innerJoin(users, eq(users.id, githubConnections.userId))
          .where(eq(users.email, userEmail));
        if (!row) throw new Error(`${userEmail} has no GitHub connection`);
        if (row.version !== 1) throw new Error(`Unexpected master key version ${row.version}`);
        return decrypt(Buffer.from(row.ciphertext), masterKey);
      },
      async stop() {
        if (stopped) return;
        stopped = true;
        if (keep) {
          console.log(
            [
              'GX_E2E_KEEP: the real stack is left running.',
              `  dashboard: ${baseURL}`,
              `  API:       ${apiURL}`,
              `  folder:    ${root}`,
            ].join('\n'),
          );
          return;
        }
        for (const c of cleanups.reverse()) await Promise.resolve(c()).catch(() => {});
        rmSync(root, { recursive: true, force: true });
      },
    };
  } catch (err) {
    for (const c of cleanups.reverse()) await Promise.resolve(c()).catch(() => {});
    if (!keep) rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

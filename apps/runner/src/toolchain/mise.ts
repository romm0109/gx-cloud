import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, delimiter, dirname, join } from 'node:path';
import type { Toolchain } from './index.js';
import type { InstalledVersion, Runtime } from './versions.js';

/**
 * The image's version manager: mise (`MISE_DATA_DIR`, writable by the sandbox user). The image's
 * default of each runtime is linked at `/opt/gx/runtimes/<runtime>` and its bin folder is on
 * PATH; Node's default is the image's own Node (`/usr/bin/node`), the one the runner runs on.
 */

export const RUNTIMES_DIR = '/opt/gx/runtimes';
const INSTALL_TIMEOUT_MS = 15 * 60_000;
const QUERY_TIMEOUT_MS = 60_000;

export type Exec = (
  file: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ ok: boolean; stdout: string; output: string }>;

export const exec: Exec = (file, args, opts) =>
  new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 50 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const output = `${stdout}${stderr}${err && !stderr ? `\n${err.message}` : ''}`;
        resolve({ ok: !err, stdout, output: output.slice(-20_000) });
      },
    );
  });

/** `mise ls --installed --json`: `{ node: [{ version, install_path }] }`, or a list for one tool. */
export function parseMiseList(
  text: string,
  runtime: Runtime,
): InstalledVersion[] {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  const entries = Array.isArray(data)
    ? data
    : data && typeof data === 'object'
      ? (data as Record<string, unknown>)[runtime]
      : null;
  if (!Array.isArray(entries)) return [];
  return entries.flatMap((e) => {
    const v = e as { version?: unknown; install_path?: unknown; installed?: unknown };
    if (typeof v.version !== 'string' || typeof v.install_path !== 'string')
      return [];
    if (v.installed === false) return [];
    return [{ version: v.version, path: v.install_path }];
  });
}

/** The first `name` on PATH, or null. */
export function onPath(name: string, path = process.env.PATH ?? ''): string | null {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, name);
    if (existsSync(file)) return file;
  }
  return null;
}

export class MiseToolchain implements Toolchain {
  readonly dataDir: string;

  constructor(
    private readonly o: {
      mise: string;
      /** MISE_DATA_DIR (the image's `/opt/mise`). */
      dataDir?: string;
      runtimesDir?: string;
      /** The image's Node, whose corepack fetches package managers (`/usr/bin`). */
      nodeBin?: string;
      exec?: Exec;
      env?: () => NodeJS.ProcessEnv;
    },
  ) {
    this.dataDir =
      o.dataDir ??
      process.env.MISE_DATA_DIR ??
      join(process.env.HOME ?? tmpdir(), '.local', 'share', 'mise');
  }

  private run(args: string[], timeoutMs: number, file = this.o.mise, cwd = tmpdir()) {
    // Outside the repo: mise doesn't read (or ask to trust) the repo's own config files.
    return (this.o.exec ?? exec)(file, args, {
      cwd,
      env: { ...(this.o.env?.() ?? process.env), MISE_YES: '1' },
      timeoutMs,
    });
  }

  async installed(runtime: Runtime): Promise<InstalledVersion[]> {
    const r = await this.run(['ls', '--installed', '--json', runtime], QUERY_TIMEOUT_MS);
    return r.ok ? parseMiseList(r.stdout, runtime) : [];
  }

  async defaultVersion(runtime: Runtime): Promise<InstalledVersion | null> {
    if (runtime === 'node') return { version: process.versions.node, path: null };
    try {
      const target = await realpath(join(this.o.runtimesDir ?? RUNTIMES_DIR, runtime));
      return { version: basename(target), path: null };
    } catch {
      return null;
    }
  }

  async install(runtime: Runtime, spec: string): Promise<{ ok: boolean; output: string }> {
    const r = await this.run(['install', `${runtime}@${spec}`], INSTALL_TIMEOUT_MS);
    if (!r.ok || runtime !== 'node') return r;
    // A downloaded Node gets corepack's pnpm and yarn commands, like the image's own versions.
    const where = await this.run(['where', `node@${spec}`], QUERY_TIMEOUT_MS);
    const corepack = join(where.stdout.trim(), 'bin', 'corepack');
    if (where.ok && existsSync(corepack)) await this.run(['enable'], QUERY_TIMEOUT_MS, corepack);
    return r;
  }

  async fetchPackageManager(
    dir: string,
    packageManager: string,
  ): Promise<{ ok: boolean; output: string }> {
    // The image's corepack: its Node sends downloads through the proxy (NODE_USE_ENV_PROXY), and
    // the cache (COREPACK_HOME) is shared by every Node version's corepack.
    const corepack = join(this.o.nodeBin ?? dirname(process.execPath), 'corepack');
    return this.run(['install'], INSTALL_TIMEOUT_MS, corepack, dir).then((r) =>
      r.ok ? r : { ...r, output: `corepack install (${packageManager}):\n${r.output}` },
    );
  }
}

/** The image's toolchain, or null where mise isn't installed (a local run, tests). */
export function createToolchain(): Toolchain | null {
  if (process.env.GX_TOOLCHAIN === 'off') return null;
  const mise = onPath('mise');
  return mise ? new MiseToolchain({ mise }) : null;
}

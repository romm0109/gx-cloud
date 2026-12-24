import { createReadStream } from 'node:fs';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import type { RunnerRepoConfig } from '@graph-execution-cloud/contracts';
import type { RunnerContext } from '../context.js';
import { log } from '../log.js';
import { progress } from '../progress.js';
import { repoDir } from '../repos.js';
import { repoFileReader } from './detect.js';
import { markDownloadsClosed, planToolchain, type Toolchain } from './index.js';
import { exec as defaultExec, type Exec } from './mise.js';
import { RUNTIMES, RUNTIME_NAMES, type Runtime } from './versions.js';

/**
 * The sandbox's download window (server: egress/downloads.ts). Runs once per sandbox, before any
 * repo code (no install command, no agent):
 *
 * 1. Unpacks the versions an earlier sandbox of this run downloaded (`config.toolchainUrl`).
 * 2. Works out which versions the repos ask for that the sandbox still lacks.
 * 3. If any: opens the window, downloads them, and uploads every version this run downloaded
 *    (kind `toolchain`, the run's own key), so the run's later sandboxes don't open it again.
 * 4. Closes the window for good, also when it never opened: from then on nothing in the sandbox
 *    can open it, even with the run token.
 *
 * Nothing here is fatal: a version that couldn't be downloaded falls back to the default, with a
 * note, when `prepareToolchain` picks the repo's versions.
 */

/** A repo's `runtime` from `.gx/setup.json` or its saved setup, when known before setup. */
export type RuntimeOf = (
  repo: RunnerRepoConfig,
) => Record<string, string> | Promise<Record<string, string>>;

const ran = new WeakSet<RunnerContext>();
const TAR_TIMEOUT_MS = 10 * 60_000;

/** The versions installed now, by install folder. */
async function installedPaths(tc: Toolchain): Promise<Set<string>> {
  const all = await Promise.all(RUNTIMES.map((r) => tc.installed(r)));
  return new Set(all.flat().flatMap((v) => (v.path ? [v.path] : [])));
}

/** The versions the repos ask for that the sandbox doesn't have, as `install` would get them. */
async function missingVersions(
  ctx: RunnerContext,
  tc: Toolchain,
  runtimeOf: RuntimeOf,
): Promise<{ runtime: Runtime; spec: string }[]> {
  const wanted = new Map<string, { runtime: Runtime; spec: string }>();
  // The real toolchain, except that a download is only written down.
  const probe: Toolchain = {
    installed: (r) => tc.installed(r),
    defaultVersion: (r) => tc.defaultVersion(r),
    install: async (runtime, spec) => {
      wanted.set(`${runtime}@${spec}`, { runtime, spec });
      return { ok: false, output: '' };
    },
    fetchPackageManager: async () => ({ ok: true, output: '' }),
  };
  for (const repo of ctx.config.repos)
    await planToolchain(
      probe,
      repoFileReader(repoDir(ctx, repo.fullName)),
      await runtimeOf(repo),
    );
  return [...wanted.values()];
}

async function unpackRunVersions(
  ctx: RunnerContext,
  url: string,
  dataDir: string,
  exec: Exec,
): Promise<void> {
  const tmp = await mkdtemp(join(tmpdir(), 'gx-toolchain-'));
  try {
    const file = join(tmp, 'toolchain.tar.gz');
    await ctx.api.downloadToFile(url, file);
    await mkdir(dataDir, { recursive: true });
    const r = await exec('tar', ['-xzf', file, '-C', dataDir], {
      cwd: tmp,
      env: process.env,
      timeoutMs: TAR_TIMEOUT_MS,
    });
    if (!r.ok) throw new Error(r.output.slice(-500));
    log.info('unpacked the run’s downloaded runtime versions');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Uploads the install folders in `paths` (under `dataDir`) as the run's versions. */
async function saveRunVersions(
  ctx: RunnerContext,
  dataDir: string,
  paths: string[],
  exec: Exec,
): Promise<boolean> {
  const rel = paths
    .map((p) => relative(dataDir, p))
    .filter((p) => p && !p.startsWith('..') && !p.startsWith(sep));
  if (rel.length === 0) return false;
  const tmp = await mkdtemp(join(tmpdir(), 'gx-toolchain-'));
  try {
    const file = join(tmp, 'toolchain.tar.gz');
    const r = await exec('tar', ['-czf', file, '-C', dataDir, '--', ...rel], {
      cwd: tmp,
      env: process.env,
      timeoutMs: TAR_TIMEOUT_MS,
    });
    if (!r.ok) throw new Error(r.output.slice(-500));
    const { size } = await stat(file);
    await ctx.api.upload({ kind: 'toolchain' }, createReadStream(file), { size });
    log.info('saved the run’s downloaded runtime versions', { versions: rel, bytes: size });
    return true;
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Gets the versions every repo asks for (see above). `runtimeOf`: the repo's `.gx/setup.json` or
 * saved `runtime`, when known before setup. Call it first thing in a sandbox's setup, before any
 * repo command or agent; later calls do nothing.
 */
export async function provisionRuntimes(
  ctx: RunnerContext,
  runtimeOf: RuntimeOf = () => ({}),
  exec: Exec = defaultExec,
): Promise<void> {
  if (ran.has(ctx)) return;
  ran.add(ctx);
  let saved = false;
  try {
    const tc = ctx.toolchain;
    if (!tc) return;
    const dataDir = tc.dataDir;
    const before = await installedPaths(tc);
    if (ctx.config.toolchainUrl && dataDir) {
      try {
        await unpackRunVersions(ctx, ctx.config.toolchainUrl, dataDir, exec);
      } catch (err) {
        log.warn('unpacking the run’s runtime versions failed', { error: String(err) });
      }
    }
    const missing = await missingVersions(ctx, tc, runtimeOf);
    if (missing.length === 0) return;
    if (!(await ctx.api.openDownloads())) {
      log.warn('the download window is closed: using the image’s versions', {
        missing: missing.map((m) => `${m.runtime}@${m.spec}`),
      });
      return;
    }
    for (const m of missing) {
      progress(ctx, `Downloading ${RUNTIME_NAMES[m.runtime]} ${m.spec}`);
      const r = await tc.install(m.runtime, m.spec);
      if (!r.ok)
        log.warn('downloading a runtime version failed', {
          runtime: m.runtime,
          spec: m.spec,
          output: r.output.slice(-1000),
        });
    }
    if (dataDir) {
      // Every version this run downloaded (this sandbox's and the earlier ones'), none of the image's.
      const ours = [...(await installedPaths(tc))].filter((p) => !before.has(p));
      try {
        saved = await saveRunVersions(ctx, dataDir, ours, exec);
      } catch (err) {
        log.warn('saving the run’s runtime versions failed', { error: String(err) });
      }
    }
  } catch (err) {
    log.warn('getting the runtime versions failed, using the image’s', { error: String(err) });
  } finally {
    markDownloadsClosed(ctx);
    try {
      await ctx.api.closeDownloads(saved);
    } catch (err) {
      // The server closes the window itself after a few minutes, and refuses to open it again.
      log.warn('closing the download window failed', { error: String(err) });
    }
  }
}

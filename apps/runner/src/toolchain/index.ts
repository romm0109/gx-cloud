import { delimiter, join } from 'node:path';
import type { RunnerRepoConfig, SetupSpec } from '@graph-execution-cloud/contracts';
import type { RunnerContext } from '../context.js';
import { log } from '../log.js';
import { progress } from '../progress.js';
import { repoDir } from '../repos.js';
import {
  detectRuntimes,
  packageManagerOf,
  repoFileReader,
  usedRuntimes,
  type ReadRepoFile,
} from './detect.js';
import {
  downloadSpec,
  parseRequest,
  pickVersion,
  RUNTIME_NAMES,
  type InstalledVersion,
  type Runtime,
} from './versions.js';

/**
 * Each repo's language versions (Node, Python, Java, Ruby). The image has a few versions of each,
 * with one default on PATH. A repo that names a version (`.nvmrc`, `.python-version`,
 * `package.json` engines, `.gx/setup.json`'s `runtime`, …) gets the closest one the image has,
 * else one downloaded through the proxy, else the default with a note. A repo that names none
 * gets the defaults. Go, Rust and the Node package managers pick their own versions (go.mod's
 * toolchain, rust-toolchain.toml, package.json's packageManager through corepack).
 */

/** The sandbox's version manager (`MiseToolchain` in the image; a fake in tests). */
export interface Toolchain {
  /**
   * The folder every installed version is under (mise's MISE_DATA_DIR): the run's downloaded
   * versions are saved and unpacked relative to it. Unset: they aren't saved.
   */
  readonly dataDir?: string;
  /** The versions of `runtime` the sandbox has, downloaded ones included. */
  installed(runtime: Runtime): Promise<InstalledVersion[]>;
  /** The version on PATH when the repo asks for none (path null: nothing to add to PATH). */
  defaultVersion(runtime: Runtime): Promise<InstalledVersion | null>;
  /** Downloads `spec` of `runtime` (`20`, `3.9`, `temurin-17`). */
  install(runtime: Runtime, spec: string): Promise<{ ok: boolean; output: string }>;
  /** Fetches the repo's package manager (`pnpm@9.1.0`) into corepack's cache. */
  fetchPackageManager(
    dir: string,
    packageManager: string,
  ): Promise<{ ok: boolean; output: string }>;
}

export interface ChosenVersion {
  runtime: Runtime;
  version: string;
  /** The install folder, or null for the default already on PATH. */
  path: string | null;
  /** Where the version came from: a file (`.nvmrc`), or `default`. */
  source: string;
  /** Why the repo's own version isn't the one used, when it isn't. */
  note?: string;
}

export interface ToolchainPlan {
  chosen: ChosenVersion[];
  /** Variables the repo's commands run with: PATH with the chosen versions first, JAVA_HOME. */
  env: Record<string, string>;
}

/** The variables for `chosen`: their bin folders first on PATH, and JAVA_HOME for Java. */
export function toolchainEnv(
  chosen: ChosenVersion[],
  basePath = process.env.PATH ?? '',
): Record<string, string> {
  const withPath = chosen.filter((c) => c.path);
  if (withPath.length === 0) return {};
  const env: Record<string, string> = {
    PATH: [...withPath.map((c) => join(c.path!, 'bin')), basePath]
      .filter(Boolean)
      .join(delimiter),
  };
  const java = withPath.find((c) => c.runtime === 'java');
  if (java) env.JAVA_HOME = java.path!;
  return env;
}

/** One version for one runtime: the repo's request, else the default. */
async function chooseVersion(
  tc: Toolchain,
  runtime: Runtime,
  wanted: { spec: string; source: string } | undefined,
): Promise<ChosenVersion | null> {
  const fallback = await tc.defaultVersion(runtime);
  const asDefault = (note?: string): ChosenVersion | null =>
    fallback
      ? {
          runtime,
          version: fallback.version,
          path: null,
          source: 'default',
          ...(note ? { note } : {}),
        }
      : null;
  if (!wanted) return asDefault();
  const name = RUNTIME_NAMES[runtime];
  const request = parseRequest(runtime, wanted.spec);
  if (!request)
    return asDefault(
      `${wanted.source} asks for ${name} "${wanted.spec}", which isn't a version this sandbox can provide`,
    );
  const have = await tc.installed(runtime);
  let pick = pickVersion(request, have, fallback);
  if (!pick) {
    const spec = downloadSpec(runtime, request);
    if (spec) {
      log.info('downloading a runtime', { runtime, spec, source: wanted.source });
      const r = await tc.install(runtime, spec);
      if (r.ok) pick = pickVersion(request, await tc.installed(runtime), fallback);
      else
        log.warn('a runtime download failed', {
          runtime,
          spec,
          output: r.output.slice(-1000),
        });
    }
  }
  if (!pick)
    return asDefault(
      `${wanted.source} asks for ${name} ${wanted.spec}, which couldn't be downloaded`,
    );
  return {
    runtime,
    version: pick.version,
    path: pick === fallback ? null : pick.path,
    source: wanted.source,
  };
}

/**
 * The repo's versions: those it asks for, else the defaults, for each language it uses (and each
 * it names a version of). Never throws on a version it can't provide: the default is used and
 * the install's own error says the rest.
 */
export async function planToolchain(
  tc: Toolchain,
  read: ReadRepoFile,
  explicit: Record<string, string>,
): Promise<ToolchainPlan> {
  const wanted = await detectRuntimes(read, explicit);
  const used = await usedRuntimes(read, wanted);
  const chosen: ChosenVersion[] = [];
  for (const runtime of used) {
    const w = wanted.find((x) => x.runtime === runtime);
    const c = await chooseVersion(tc, runtime, w);
    if (c) chosen.push(c);
  }
  return { chosen, env: toolchainEnv(chosen) };
}

/** `Node 20.18.1 (.nvmrc), Python 3.12.7 (default)`. */
export function describeToolchain(chosen: ChosenVersion[]): string {
  return chosen
    .map((c) => `${RUNTIME_NAMES[c.runtime]} ${c.version} (${c.source})`)
    .join(', ');
}

const plans = new WeakMap<RunnerContext, Map<string, ToolchainPlan>>();

/** Sandboxes whose download window closed: a download can only fail there (the proxy refuses it). */
const downloadsClosed = new WeakSet<RunnerContext>();

/** Called when the sandbox's download window closes (`provisionRuntimes`), whether or not it opened. */
export function markDownloadsClosed(ctx: RunnerContext): void {
  downloadsClosed.add(ctx);
}

/** `tc` without downloads: the repo gets a version the sandbox has, else the default with a note. */
function withoutDownloads(tc: Toolchain): Toolchain {
  return {
    dataDir: tc.dataDir,
    installed: (r) => tc.installed(r),
    defaultVersion: (r) => tc.defaultVersion(r),
    install: async () => ({ ok: false, output: 'the sandbox’s download window is closed' }),
    fetchPackageManager: (dir, pm) => tc.fetchPackageManager(dir, pm),
  };
}

/** The variables a repo's commands run with, once `prepareToolchain` ran for it ({} before). */
export function toolchainEnvOf(
  ctx: RunnerContext,
  repo: Pick<RunnerRepoConfig, 'runRepoId'>,
): Record<string, string> {
  return plans.get(ctx)?.get(repo.runRepoId)?.env ?? {};
}

/**
 * Picks the repo's versions (downloading what the image lacks) and fetches its package manager,
 * before its first command. Runs again in each sandbox: downloads aren't in a checkpoint. A
 * sandbox without a version manager (tests, a local run) keeps whatever is on PATH.
 */
export async function prepareToolchain(
  ctx: RunnerContext,
  repo: RunnerRepoConfig,
  spec: Pick<SetupSpec, 'runtime'>,
): Promise<ToolchainPlan> {
  const empty: ToolchainPlan = { chosen: [], env: {} };
  if (!ctx.toolchain) return empty;
  // Downloads happen in `provisionRuntimes`' window, before any repo code. After it, trying one
  // again (a setup agent's new `runtime`, a later setup) only waits on retries that can't work.
  const tc = downloadsClosed.has(ctx) ? withoutDownloads(ctx.toolchain) : ctx.toolchain;
  const dir = repoDir(ctx, repo.fullName);
  const read = repoFileReader(dir);
  let plan = empty;
  try {
    plan = await planToolchain(tc, read, spec.runtime ?? {});
  } catch (err) {
    // Picking versions is a convenience: the repo's commands still run on the defaults.
    log.warn('picking runtime versions failed, using the defaults', {
      repo: repo.fullName,
      error: String(err),
    });
  }
  if (!plans.has(ctx)) plans.set(ctx, new Map());
  plans.get(ctx)!.set(repo.runRepoId, plan);
  if (plan.chosen.length > 0) {
    log.info('runtime versions', {
      repo: repo.fullName,
      chosen: plan.chosen.map(({ runtime, version, source, note }) => ({
        runtime,
        version,
        source,
        note,
      })),
    });
    progress(ctx, `Using ${describeToolchain(plan.chosen)} for ${repo.fullName}`);
    for (const c of plan.chosen)
      if (c.note) progress(ctx, `${c.note}: using ${RUNTIME_NAMES[c.runtime]} ${c.version} instead`);
  }
  const pm = await packageManagerOf(read);
  if (pm) {
    const r = await tc.fetchPackageManager(dir, pm);
    // Not fatal: the install command fails with corepack's own message if it really can't.
    if (!r.ok)
      log.warn('fetching the package manager failed', {
        repo: repo.fullName,
        packageManager: pm,
        output: r.output.slice(-1000),
      });
  }
  return plan;
}

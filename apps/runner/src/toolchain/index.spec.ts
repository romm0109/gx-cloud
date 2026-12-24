import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RunnerRepoConfig } from '@graph-execution-cloud/contracts';
import type { RunnerContext } from '../context.js';
import type { ReadRepoFile } from './detect.js';
import {
  describeToolchain,
  markDownloadsClosed,
  planToolchain,
  prepareToolchain,
  toolchainEnv,
  toolchainEnvOf,
  type Toolchain,
} from './index.js';
import type { InstalledVersion, Runtime } from './versions.js';

const repo = (files: Record<string, string>): ReadRepoFile => async (path) =>
  files[path] ?? null;

/** A sandbox with these versions, `defaults` on PATH, and downloads that add `downloadable`. */
function fakeToolchain(o: {
  installed?: Partial<Record<Runtime, string[]>>;
  defaults?: Partial<Record<Runtime, string>>;
  downloadable?: Partial<Record<Runtime, Record<string, string>>>;
}) {
  const have: Partial<Record<Runtime, InstalledVersion[]>> = {};
  for (const [r, versions] of Object.entries(o.installed ?? {}))
    have[r as Runtime] = versions!.map((v) => ({ version: v, path: `/opt/mise/installs/${r}/${v}` }));
  const tc: Toolchain & { installs: string[]; fetched: string[] } = {
    installs: [],
    fetched: [],
    installed: async (r) => have[r] ?? [],
    defaultVersion: async (r) => (o.defaults?.[r] ? { version: o.defaults[r]!, path: null } : null),
    install: async (r, spec) => {
      tc.installs.push(`${r}@${spec}`);
      const version = o.downloadable?.[r]?.[spec];
      if (!version) return { ok: false, output: `no ${r}@${spec}` };
      (have[r] ??= []).push({ version, path: `/opt/mise/installs/${r}/${version}` });
      return { ok: true, output: '' };
    },
    fetchPackageManager: async (_dir, pm) => {
      tc.fetched.push(pm);
      return { ok: true, output: '' };
    },
  };
  return tc;
}

const IMAGE = {
  installed: { node: ['20.19.2', '24.4.0'], python: ['3.11.13', '3.12.11', '3.13.5'], java: ['temurin-17.0.15+6', 'temurin-21.0.7+6.0.LTS'] },
  defaults: { node: '22.21.0', python: '3.12.11', java: 'temurin-21.0.7+6.0.LTS', ruby: '3.4.4' },
};

describe('planToolchain', () => {
  it('uses the defaults for a repo that names no version, changing nothing on PATH', async () => {
    const tc = fakeToolchain(IMAGE);
    const plan = await planToolchain(
      tc,
      repo({ 'package.json': '{}', 'requirements.txt': 'flask' }),
      {},
    );
    expect(plan.chosen).toEqual([
      { runtime: 'node', version: '22.21.0', path: null, source: 'default' },
      { runtime: 'python', version: '3.12.11', path: null, source: 'default' },
    ]);
    expect(plan.env).toEqual({});
    expect(tc.installs).toEqual([]);
  });

  it('lists nothing for a repo with no language the image manages', async () => {
    const plan = await planToolchain(fakeToolchain(IMAGE), repo({ 'go.mod': 'module x' }), {});
    expect(plan).toEqual({ chosen: [], env: {} });
  });

  it('puts an installed version the repo asks for first on PATH', async () => {
    const plan = await planToolchain(
      fakeToolchain(IMAGE),
      repo({ '.nvmrc': '20', '.java-version': '17' }),
      {},
    );
    expect(plan.chosen).toEqual([
      { runtime: 'node', version: '20.19.2', path: '/opt/mise/installs/node/20.19.2', source: '.nvmrc' },
      { runtime: 'java', version: 'temurin-17.0.15+6', path: '/opt/mise/installs/java/temurin-17.0.15+6', source: '.java-version' },
    ]);
    expect(plan.env.JAVA_HOME).toBe('/opt/mise/installs/java/temurin-17.0.15+6');
    expect(plan.env.PATH.split(delimiter).slice(0, 2)).toEqual([
      '/opt/mise/installs/node/20.19.2/bin',
      '/opt/mise/installs/java/temurin-17.0.15+6/bin',
    ]);
  });

  it('keeps the default when it satisfies a range', async () => {
    const plan = await planToolchain(
      fakeToolchain(IMAGE),
      repo({ 'package.json': JSON.stringify({ engines: { node: '>=18' } }) }),
      {},
    );
    expect(plan.chosen).toEqual([
      { runtime: 'node', version: '22.21.0', path: null, source: 'package.json engines' },
    ]);
    expect(plan.env).toEqual({});
  });

  it('downloads a version the image doesn’t have', async () => {
    const tc = fakeToolchain({ ...IMAGE, downloadable: { node: { '18': '18.20.8' } } });
    const plan = await planToolchain(tc, repo({ '.nvmrc': 'lts/hydrogen' }), {});
    expect(tc.installs).toEqual(['node@18']);
    expect(plan.chosen).toEqual([
      { runtime: 'node', version: '18.20.8', path: '/opt/mise/installs/node/18.20.8', source: '.nvmrc' },
    ]);
  });

  it('falls back to the default, with a note, when the download fails', async () => {
    const tc = fakeToolchain(IMAGE);
    const plan = await planToolchain(tc, repo({ '.python-version': '3.8' }), {});
    expect(tc.installs).toEqual(['python@3.8']);
    expect(plan.chosen).toEqual([
      {
        runtime: 'python',
        version: '3.12.11',
        path: null,
        source: 'default',
        note: ".python-version asks for Python 3.8, which couldn't be downloaded",
      },
    ]);
  });

  it('falls back to the default, with a note, for a version it can’t read', async () => {
    const plan = await planToolchain(fakeToolchain(IMAGE), repo({ '.python-version': 'pypy3.10' }), {});
    expect(plan.chosen[0]).toMatchObject({ runtime: 'python', source: 'default', path: null });
    expect(plan.chosen[0].note).toContain('pypy3.10');
  });

  it('takes the setup file’s runtime first', async () => {
    const plan = await planToolchain(
      fakeToolchain(IMAGE),
      repo({ '.python-version': '3.11' }),
      { python: '3.13' },
    );
    expect(plan.chosen).toEqual([
      { runtime: 'python', version: '3.13.5', path: '/opt/mise/installs/python/3.13.5', source: '.gx/setup.json' },
    ]);
  });

  it('skips a runtime the image has no default of, when the repo names no version', async () => {
    const plan = await planToolchain(fakeToolchain({}), repo({ 'package.json': '{}' }), {});
    expect(plan.chosen).toEqual([]);
  });
});

describe('toolchainEnv', () => {
  it('adds nothing for defaults', () => {
    expect(
      toolchainEnv([{ runtime: 'node', version: '22.1.0', path: null, source: 'default' }], '/usr/bin'),
    ).toEqual({});
  });

  it('puts the chosen bin folders before PATH', () => {
    expect(
      toolchainEnv(
        [{ runtime: 'python', version: '3.11.1', path: '/m/python/3.11.1', source: '.python-version' }],
        '/usr/bin',
      ),
    ).toEqual({ PATH: ['/m/python/3.11.1/bin', '/usr/bin'].join(delimiter) });
  });
});

describe('describeToolchain', () => {
  it('names each version and where it came from', () => {
    expect(
      describeToolchain([
        { runtime: 'node', version: '20.1.0', path: '/x', source: '.nvmrc' },
        { runtime: 'python', version: '3.12.1', path: null, source: 'default' },
      ]),
    ).toBe('Node 20.1.0 (.nvmrc), Python 3.12.1 (default)');
  });
});

describe('prepareToolchain', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function context(files: Record<string, string>, toolchain: Toolchain | null) {
    const workdir = mkdtempSync(join(tmpdir(), 'gx-toolchain-'));
    dirs.push(workdir);
    const r = { runRepoId: 'rr1', fullName: 'acme/app' } as RunnerRepoConfig;
    const dir = join(workdir, 'repos', 'acme', 'app');
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    const emit = vi.fn();
    const ctx = {
      workdir,
      toolchain,
      api: { emit },
      config: { repos: [r] },
      state: {},
    } as unknown as RunnerContext;
    return { ctx, r, emit };
  }

  it('does nothing without a toolchain (tests, a local run)', async () => {
    const { ctx, r } = context({ '.nvmrc': '20' }, null);
    expect(await prepareToolchain(ctx, r, { runtime: {} })).toEqual({ chosen: [], env: {} });
    expect(toolchainEnvOf(ctx, r)).toEqual({});
  });

  it('keeps the repo’s env for its commands, reports the versions and fetches the package manager', async () => {
    const tc = fakeToolchain(IMAGE);
    const { ctx, r, emit } = context(
      { '.nvmrc': '20', 'package.json': '{"packageManager":"pnpm@9.15.0"}' },
      tc,
    );
    await prepareToolchain(ctx, r, { runtime: {} });
    expect(toolchainEnvOf(ctx, r).PATH?.split(delimiter)[0]).toBe('/opt/mise/installs/node/20.19.2/bin');
    expect(tc.fetched).toEqual(['pnpm@9.15.0']);
    expect(JSON.stringify(emit.mock.calls)).toContain('Using Node 20.19.2 (.nvmrc) for acme/app');
  });

  it('doesn’t try a download once the sandbox’s download window closed', async () => {
    const tc = fakeToolchain({ ...IMAGE, downloadable: { ruby: { '3.3': '3.3.6' } } });
    const { ctx, r, emit } = context({ '.ruby-version': '3.3.6' }, tc);
    markDownloadsClosed(ctx);
    const plan = await prepareToolchain(ctx, r, { runtime: {} });
    expect(tc.installs).toEqual([]);
    expect(plan.chosen).toEqual([
      expect.objectContaining({ runtime: 'ruby', version: '3.4.4', source: 'default' }),
    ]);
    expect(JSON.stringify(emit.mock.calls)).toContain("which couldn't be downloaded");
  });

  it('still picks a version the sandbox has once the window closed', async () => {
    const tc = fakeToolchain(IMAGE);
    const { ctx, r } = context({ '.nvmrc': '20' }, tc);
    markDownloadsClosed(ctx);
    await prepareToolchain(ctx, r, { runtime: {} });
    expect(toolchainEnvOf(ctx, r).PATH?.split(delimiter)[0]).toBe('/opt/mise/installs/node/20.19.2/bin');
    expect(tc.installs).toEqual([]);
  });

  it('says so when the repo’s version couldn’t be provided', async () => {
    const { ctx, r, emit } = context({ '.ruby-version': '2.7.8' }, fakeToolchain(IMAGE));
    await prepareToolchain(ctx, r, { runtime: {} });
    expect(JSON.stringify(emit.mock.calls)).toContain(
      ".ruby-version asks for Ruby 2.7.8, which couldn't be downloaded: using Ruby 3.4.4 instead",
    );
    expect(toolchainEnvOf(ctx, r)).toEqual({});
  });

  it('uses the defaults when picking the versions fails', async () => {
    const tc = fakeToolchain(IMAGE);
    tc.installed = async () => {
      throw new Error('mise broke');
    };
    const { ctx, r } = context({ '.nvmrc': '20' }, tc);
    expect(await prepareToolchain(ctx, r, { runtime: {} })).toEqual({ chosen: [], env: {} });
  });
});

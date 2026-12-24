import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import type { RunnerRepoConfig, UploadRequest } from '@graph-execution-cloud/contracts';
import type { RunnerContext } from '../context.js';
import { provisionRuntimes } from './downloads.js';
import type { Toolchain } from './index.js';
import type { InstalledVersion, Runtime } from './versions.js';

const DATA = '/opt/mise';

/** The image has Node 20 and Python 3.12 installed; `downloadable` versions can be added. */
function fakeToolchain(downloadable: Record<string, string> = {}) {
  const have: Partial<Record<Runtime, InstalledVersion[]>> = {
    node: [{ version: '20.19.2', path: `${DATA}/installs/node/20.19.2` }],
    python: [{ version: '3.12.11', path: `${DATA}/installs/python/3.12.11` }],
  };
  const installs: string[] = [];
  const tc: Toolchain = {
    dataDir: DATA,
    installed: async (r) => have[r] ?? [],
    defaultVersion: async (r) =>
      ({ node: '22.21.0', python: '3.12.11', java: 'temurin-21.0.7', ruby: '3.4.4' })[r]
        ? { version: { node: '22.21.0', python: '3.12.11', java: 'temurin-21.0.7', ruby: '3.4.4' }[r], path: null }
        : null,
    install: async (r, spec) => {
      installs.push(`${r}@${spec}`);
      const version = downloadable[`${r}@${spec}`];
      if (!version) return { ok: false, output: 'not found' };
      (have[r] ??= []).push({ version, path: `${DATA}/installs/${r}/${version}` });
      return { ok: true, output: '' };
    },
    fetchPackageManager: async () => ({ ok: true, output: '' }),
  };
  return { tc, installs, have };
}

describe('provisionRuntimes', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  function setup(o: {
    files?: Record<string, string>;
    toolchain: Toolchain | null;
    open?: boolean;
    toolchainUrl?: string | null;
  }) {
    const workdir = mkdtempSync(join(tmpdir(), 'gx-downloads-'));
    dirs.push(workdir);
    const repo = { runRepoId: 'rr1', fullName: 'acme/app' } as RunnerRepoConfig;
    const dir = join(workdir, 'repos', 'acme', 'app');
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(o.files ?? {})) writeFileSync(join(dir, name), text);
    const calls: string[] = [];
    const uploads: UploadRequest[] = [];
    const ctx = {
      workdir,
      toolchain: o.toolchain,
      config: { repos: [repo], toolchainUrl: o.toolchainUrl ?? null },
      state: {},
      api: {
        emit: () => {},
        openDownloads: async () => {
          calls.push('open');
          return o.open ?? true;
        },
        closeDownloads: async (saved: boolean) => {
          calls.push(`close saved=${saved}`);
        },
        downloadToFile: async (url: string) => {
          calls.push(`download ${url}`);
          return { bytes: 1 };
        },
        upload: async (input: UploadRequest, _body: Readable) => {
          uploads.push(input);
          calls.push(`upload ${input.kind}`);
          return { key: 'runs/r/toolchain.tar.gz' };
        },
      },
    } as unknown as RunnerContext;
    const tars: string[][] = [];
    return { ctx, calls, uploads, tars };
  }

  it('closes the window without opening it when the image has every version (no version files)', async () => {
    const { tc, installs } = fakeToolchain();
    const s = setup({ files: { 'package.json': '{}', 'requirements.txt': '' }, toolchain: tc });
    await provisionRuntimes(s.ctx, () => ({}), (f, a) => recordTar(s, f, a));
    expect(s.calls).toEqual(['close saved=false']);
    expect(installs).toEqual([]);
  });

  it('opens the window, downloads, uploads only the downloaded versions, then closes it', async () => {
    const { tc, installs } = fakeToolchain({ 'python@3.9': '3.9.23', 'java@temurin-17': 'temurin-17.0.15' });
    const s = setup({ files: { '.python-version': '3.9', '.java-version': '17' }, toolchain: tc });
    await provisionRuntimes(s.ctx, () => ({}), (f, a) => recordTar(s, f, a));
    expect(installs).toEqual(['python@3.9', 'java@temurin-17']);
    expect(s.calls).toEqual(['open', 'tar -czf', 'upload toolchain', 'close saved=true']);
    expect(s.uploads).toEqual([{ kind: 'toolchain' }]);
    expect(s.tars[0]!.slice(2)).toEqual([
      '-C',
      DATA,
      '--',
      'installs/python/3.9.23',
      'installs/java/temurin-17.0.15',
    ]);
  });

  it('downloads nothing when the server refuses to open the window', async () => {
    const { tc, installs } = fakeToolchain({ 'python@3.9': '3.9.23' });
    const s = setup({ files: { '.python-version': '3.9' }, toolchain: tc, open: false });
    await provisionRuntimes(s.ctx, () => ({}), (f, a) => recordTar(s, f, a));
    expect(installs).toEqual([]);
    expect(s.calls).toEqual(['open', 'close saved=false']);
  });

  it('unpacks the run’s saved versions first, and needs no window when they cover the repo', async () => {
    const { tc, have } = fakeToolchain();
    const s = setup({
      files: { '.python-version': '3.9' },
      toolchain: tc,
      toolchainUrl: 'https://s3/runs/r/toolchain.tar.gz',
    });
    await provisionRuntimes(s.ctx, () => ({}), (f, a) => {
      // Unpacking adds the run's Python 3.9.
      if (a[0] === '-xzf') have.python!.push({ version: '3.9.23', path: `${DATA}/installs/python/3.9.23` });
      return recordTar(s, f, a);
    });
    expect(s.calls).toEqual([
      'download https://s3/runs/r/toolchain.tar.gz',
      'tar -xzf',
      'close saved=false',
    ]);
  });

  it('saves the earlier sandbox’s versions again with the new ones', async () => {
    const { tc, have } = fakeToolchain({ 'java@temurin-17': 'temurin-17.0.15' });
    const s = setup({
      files: { '.python-version': '3.9', '.java-version': '17' },
      toolchain: tc,
      toolchainUrl: 'https://s3/t',
    });
    await provisionRuntimes(s.ctx, () => ({}), (f, a) => {
      if (a[0] === '-xzf') have.python!.push({ version: '3.9.23', path: `${DATA}/installs/python/3.9.23` });
      return recordTar(s, f, a);
    });
    expect(s.tars.find((a) => a[0] === '-czf')!.slice(5)).toEqual([
      'installs/python/3.9.23',
      'installs/java/temurin-17.0.15',
    ]);
    expect(s.calls.at(-1)).toBe('close saved=true');
  });

  it('closes the window when a download fails, and saves nothing new', async () => {
    const { tc } = fakeToolchain();
    const s = setup({ files: { '.ruby-version': '2.7.8' }, toolchain: tc });
    await provisionRuntimes(s.ctx, () => ({}), (f, a) => recordTar(s, f, a));
    expect(s.calls).toEqual(['open', 'close saved=false']);
  });

  it('takes the setup file’s runtime', async () => {
    const { tc, installs } = fakeToolchain({ 'python@3.10': '3.10.18' });
    const s = setup({ files: {}, toolchain: tc });
    await provisionRuntimes(s.ctx, async () => ({ python: '3.10' }), (f, a) => recordTar(s, f, a));
    expect(installs).toEqual(['python@3.10']);
  });

  it('runs once per sandbox', async () => {
    const { tc } = fakeToolchain();
    const s = setup({ toolchain: tc });
    await provisionRuntimes(s.ctx, () => ({}), (f, a) => recordTar(s, f, a));
    await provisionRuntimes(s.ctx, () => ({}), (f, a) => recordTar(s, f, a));
    expect(s.calls).toEqual(['close saved=false']);
  });

  it('still closes the window without a toolchain', async () => {
    const s = setup({ files: { '.nvmrc': '18' }, toolchain: null });
    await provisionRuntimes(s.ctx);
    expect(s.calls).toEqual(['close saved=false']);
  });
});

function recordTar(
  s: { tars: string[][]; calls: string[] },
  file: string,
  args: string[],
): Promise<{ ok: boolean; stdout: string; output: string }> {
  if (file === 'tar') {
    s.tars.push(args);
    s.calls.push(`tar ${args[0]}`);
    if (args[0] === '-czf') writeFileSync(args[1]!, 'archive');
  }
  return Promise.resolve({ ok: true, stdout: '', output: '' });
}

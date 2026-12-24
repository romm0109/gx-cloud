import { mkdtempSync, mkdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MiseToolchain, onPath, parseMiseList, type Exec } from './mise.js';

describe('parseMiseList', () => {
  it('reads a list for one tool, or a map of tools', () => {
    const list = '[{"version":"20.19.2","install_path":"/opt/mise/installs/node/20.19.2"}]';
    expect(parseMiseList(list, 'node')).toEqual([
      { version: '20.19.2', path: '/opt/mise/installs/node/20.19.2' },
    ]);
    expect(
      parseMiseList(
        JSON.stringify({
          python: [
            { version: '3.12.11', install_path: '/p/3.12.11' },
            { version: '3.9.1', install_path: '/p/3.9.1', installed: false },
          ],
        }),
        'python',
      ),
    ).toEqual([{ version: '3.12.11', path: '/p/3.12.11' }]);
  });

  it('is empty for output it can’t read', () => {
    expect(parseMiseList('', 'node')).toEqual([]);
    expect(parseMiseList('{"java":[]}', 'node')).toEqual([]);
    expect(parseMiseList('[{"version":1}]', 'node')).toEqual([]);
  });
});

describe('MiseToolchain', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const temp = () => {
    const d = mkdtempSync(join(tmpdir(), 'gx-mise-'));
    dirs.push(d);
    return d;
  };

  function recording(reply: (file: string, args: string[]) => { ok: boolean; stdout?: string }) {
    const calls: { file: string; args: string[]; cwd: string; yes?: string }[] = [];
    const exec: Exec = async (file, args, opts) => {
      calls.push({ file, args, cwd: opts.cwd, yes: opts.env.MISE_YES });
      const r = reply(file, args);
      return { ok: r.ok, stdout: r.stdout ?? '', output: r.stdout ?? '' };
    };
    return { calls, exec };
  }

  it('asks mise outside the repo, without prompts', async () => {
    const { calls, exec } = recording(() => ({ ok: true, stdout: '[]' }));
    await new MiseToolchain({ mise: '/usr/local/bin/mise', exec, env: () => ({}) }).installed('java');
    expect(calls).toEqual([
      { file: '/usr/local/bin/mise', args: ['ls', '--installed', '--json', 'java'], cwd: tmpdir(), yes: '1' },
    ]);
  });

  it('lists nothing when mise fails', async () => {
    const { exec } = recording(() => ({ ok: false, stdout: '[{"version":"1","install_path":"/x"}]' }));
    expect(await new MiseToolchain({ mise: 'mise', exec }).installed('node')).toEqual([]);
  });

  it('enables corepack in a downloaded Node', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'bin'));
    symlinkSync('/bin/true', join(dir, 'bin', 'corepack'));
    const { calls, exec } = recording((_f, args) =>
      args[0] === 'where' ? { ok: true, stdout: `${dir}\n` } : { ok: true },
    );
    const r = await new MiseToolchain({ mise: 'mise', exec }).install('node', '18');
    expect(r.ok).toBe(true);
    expect(calls.map((c) => [c.file, ...c.args])).toEqual([
      ['mise', 'install', 'node@18'],
      ['mise', 'where', 'node@18'],
      [join(dir, 'bin', 'corepack'), 'enable'],
    ]);
  });

  it('only installs other runtimes', async () => {
    const { calls, exec } = recording(() => ({ ok: true }));
    await new MiseToolchain({ mise: 'mise', exec }).install('python', '3.11');
    expect(calls.map((c) => c.args)).toEqual([['install', 'python@3.11']]);
  });

  it('reads each default from the image’s links; Node’s is the runner’s own', async () => {
    const dir = temp();
    mkdirSync(join(dir, 'installs', '3.12.11'), { recursive: true });
    symlinkSync(join(dir, 'installs', '3.12.11'), join(dir, 'python'));
    const tc = new MiseToolchain({ mise: 'mise', runtimesDir: dir });
    expect(await tc.defaultVersion('python')).toEqual({ version: '3.12.11', path: null });
    expect(await tc.defaultVersion('ruby')).toBeNull();
    expect(await tc.defaultVersion('node')).toEqual({ version: process.versions.node, path: null });
  });

  it('fetches the package manager with the image’s corepack, in the repo', async () => {
    const { calls, exec } = recording(() => ({ ok: false, stdout: 'no network' }));
    const r = await new MiseToolchain({ mise: 'mise', nodeBin: '/usr/bin', exec }).fetchPackageManager(
      '/w/repos/a/b',
      'pnpm@9.0.0',
    );
    expect(calls).toEqual([{ file: '/usr/bin/corepack', args: ['install'], cwd: '/w/repos/a/b', yes: '1' }]);
    expect(r).toEqual({ ok: false, stdout: 'no network', output: 'corepack install (pnpm@9.0.0):\nno network' });
  });
});

describe('onPath', () => {
  it('finds a command on PATH', () => {
    expect(onPath('sh', '/nope:/bin')).toBe('/bin/sh');
    expect(onPath('no-such-command-gx', '/bin')).toBeNull();
  });
});

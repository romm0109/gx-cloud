import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { filterEntries, filterTree, MAX_FILE_BYTES } from './filter.js';
import type { TreeEntry } from './git.js';

let n = 0;
const blob = (
  path: string,
  opts: { sha?: string; size?: number } = {},
): TreeEntry => ({
  mode: '100644',
  type: 'blob',
  sha: opts.sha ?? `sha${++n}`,
  size: opts.size ?? 10,
  path,
});

async function removed(
  head: TreeEntry[],
  base: TreeEntry[] = [],
  secrets: string[] = [],
  contents: Record<string, string> = {},
) {
  const bySha = new Map(head.map((e) => [e.sha, contents[e.path] ?? '']));
  return filterEntries(head, base, secrets, async (sha) =>
    Buffer.from(bySha.get(sha) ?? ''),
  );
}

describe('filterEntries', () => {
  it('removes installed dependencies at any depth', async () => {
    const r = await removed([
      blob('node_modules/x/index.js'),
      blob('packages/a/node_modules/y/index.js'),
      blob('.pnpm-store/v3/files/abc'),
      blob('vendor/bundle/ruby/gem.rb'),
      blob('.venv/lib/site.py'),
      blob('venv/bin/python'),
      blob('src/__pycache__/a.pyc'),
      blob('vendor/other/lib.rb'),
      blob('src/node_modules.ts'),
    ]);
    expect(r).toEqual([
      { path: 'node_modules/x/index.js', reason: 'dependencies' },
      { path: 'packages/a/node_modules/y/index.js', reason: 'dependencies' },
      { path: '.pnpm-store/v3/files/abc', reason: 'dependencies' },
      { path: 'vendor/bundle/ruby/gem.rb', reason: 'dependencies' },
      { path: '.venv/lib/site.py', reason: 'dependencies' },
      { path: 'venv/bin/python', reason: 'dependencies' },
      { path: 'src/__pycache__/a.pyc', reason: 'dependencies' },
    ]);
  });

  it('removes top-level and package-level build output, unless the folder is tracked on the base', async () => {
    const head = [
      blob('dist/index.js'),
      blob('build/out.js'),
      blob('.next/cache/x'),
      blob('coverage/lcov.info'),
      blob('packages/ui/package.json', { sha: 'pkg' }),
      blob('packages/ui/dist/index.js'),
      blob('src/build/helper.ts'),
      blob('tsconfig.tsbuildinfo'),
      blob('out/kept.txt'),
      blob('target/debug/app'),
    ];
    const base = [
      blob('packages/ui/package.json', { sha: 'pkg' }),
      blob('out/readme.txt'),
    ];
    expect(await removed(head, base)).toEqual([
      { path: 'dist/index.js', reason: 'build_output' },
      { path: 'build/out.js', reason: 'build_output' },
      { path: '.next/cache/x', reason: 'build_output' },
      { path: 'coverage/lcov.info', reason: 'build_output' },
      { path: 'packages/ui/dist/index.js', reason: 'build_output' },
      { path: 'tsconfig.tsbuildinfo', reason: 'build_output' },
      { path: 'target/debug/app', reason: 'build_output' },
    ]);
  });

  it('removes env files, .env.example included', async () => {
    const r = await removed([
      blob('.env'),
      blob('apps/api/.env.local'),
      blob('.env.example'),
      blob('src/env.ts'),
      blob('.envrc'),
    ]);
    expect(r).toEqual([
      { path: '.env', reason: 'env_file' },
      { path: 'apps/api/.env.local', reason: 'env_file' },
      { path: '.env.example', reason: 'env_file' },
    ]);
  });

  it('removes files over 5 MB', async () => {
    const r = await removed([
      blob('big.bin', { size: MAX_FILE_BYTES + 1 }),
      blob('edge.bin', { size: MAX_FILE_BYTES }),
    ]);
    expect(r).toEqual([{ path: 'big.bin', reason: 'too_large' }]);
  });

  it('removes files holding a test secret value, matched exactly', async () => {
    const head = [blob('a.ts'), blob('b.ts'), blob('c.ts'), blob('d.ts')];
    const r = await removed(head, [], ['sk_test_Secret42', 'abc'], {
      'a.ts': 'const key = "sk_test_Secret42";',
      'b.ts': 'const key = "SK_TEST_SECRET42";',
      'c.ts': 'const key = "sk_test_Secret4";',
      'd.ts': 'abc abc abc',
    });
    expect(r).toEqual([{ path: 'a.ts', reason: 'secret_value' }]);
  });

  it('never removes a file that is on the base unchanged', async () => {
    const base = [
      blob('node_modules/vendored.js', { sha: 's1' }),
      blob('.env.example', { sha: 's2' }),
    ];
    const head = [
      blob('node_modules/vendored.js', { sha: 's1' }),
      blob('.env.example', { sha: 's2' }),
      blob('src/a.ts'),
    ];
    expect(await removed(head, base)).toEqual([]);
    // Changed on the run's branch: removed (the job puts the base's version back).
    expect(await removed([blob('.env.example', { sha: 's3' })], base)).toEqual([
      { path: '.env.example', reason: 'env_file' },
    ]);
  });
});

describe('filterTree', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gx-filter-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const g = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=T',
        '-c',
        'user.email=t@t.dev',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      {
        cwd: dir,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
        },
      },
    )
      .toString()
      .trim();
  const write = (files: Record<string, string | Buffer>) => {
    for (const [p, c] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, p)), { recursive: true });
      writeFileSync(join(dir, p), c);
    }
  };

  it('reads the trees and blobs from git', async () => {
    g('init', '--quiet', '-b', 'main');
    write({ 'README.md': '# r\n' });
    g('add', '-A');
    g('commit', '--quiet', '-m', 'base');
    const base = g('rev-parse', 'HEAD');
    write({
      'src/a.ts': 'export const a = 1;\n',
      'node_modules/x/index.js': 'x',
      '.env': 'A=1\n',
      'big.bin': Buffer.alloc(6 * 1024 * 1024, 1),
      'src/config.ts': 'const k = "sk_live_value_123";\n',
    });
    g('add', '-A');
    g('commit', '--quiet', '-m', 'run');
    const head = g('rev-parse', 'HEAD');
    const { removed: r } = await filterTree(dir, {
      head,
      base,
      secrets: ['sk_live_value_123'],
    });
    expect(r.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
      { path: '.env', reason: 'env_file' },
      { path: 'big.bin', reason: 'too_large' },
      { path: 'node_modules/x/index.js', reason: 'dependencies' },
      { path: 'src/config.ts', reason: 'secret_value' },
    ]);
  });
});

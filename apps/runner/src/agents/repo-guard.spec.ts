import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../test/helpers.js';
import { log } from '../log.js';
import { restoreRepos, snapshotRepos } from './repo-guard.js';

const sh = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
  }).trim();

describe('repo guard', () => {
  let tmp: ReturnType<typeof tempDir>;
  let dir: string;
  beforeEach(() => {
    tmp = tempDir();
    dir = tmp.dir;
    sh(dir, 'init', '-q');
    writeFileSync(join(dir, 'README.md'), 'hello\n');
    writeFileSync(join(dir, '.gitignore'), 'node_modules\n');
    sh(dir, 'add', '.');
    sh(dir, 'commit', '-qm', 'init');
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });
  const repos = () => [{ fullName: 'acme/api', dir }];

  it('resets a new file and an edited tracked file, keeping ignored files', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const snap = await snapshotRepos(repos());
    const head = sh(dir, 'rev-parse', 'HEAD');
    writeFileSync(join(dir, 'NEW.txt'), 'x');
    writeFileSync(join(dir, 'README.md'), 'changed\n');
    execFileSync('mkdir', ['-p', join(dir, 'node_modules')]);
    writeFileSync(join(dir, 'node_modules', 'keep'), 'k');
    expect(await restoreRepos(snap)).toEqual(['acme/api']);
    expect(sh(dir, 'status', '--porcelain')).toBe('');
    expect(sh(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(existsSync(join(dir, 'NEW.txt'))).toBe(false);
    expect(readFileSync(join(dir, 'README.md'), 'utf8')).toBe('hello\n');
    expect(existsSync(join(dir, 'node_modules', 'keep'))).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      'the planner changed a repo; it was reset',
      expect.objectContaining({ agent: 'planner', repo: 'acme/api' }),
    );
  });

  it('resets a commit the planner made', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    const snap = await snapshotRepos(repos());
    const head = sh(dir, 'rev-parse', 'HEAD');
    writeFileSync(join(dir, 'NEW.txt'), 'x');
    sh(dir, 'add', '.');
    sh(dir, 'commit', '-qm', 'planner');
    expect(sh(dir, 'rev-parse', 'HEAD')).not.toBe(head);
    await restoreRepos(snap);
    expect(sh(dir, 'rev-parse', 'HEAD')).toBe(head);
    expect(sh(dir, 'status', '--porcelain')).toBe('');
    expect(existsSync(join(dir, 'NEW.txt'))).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('leaves a clean repo alone, silently', async () => {
    const warn = vi.spyOn(log, 'warn').mockImplementation(() => {});
    expect(await restoreRepos(await snapshotRepos(repos()))).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });
});

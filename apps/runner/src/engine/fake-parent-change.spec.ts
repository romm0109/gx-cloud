import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeConflictResolver } from '../agents/fake-conflict-resolver.js';
import { sh, tempDir, writeFiles } from '../test/helpers.js';
import { changeParentBranch, PARENT_CHANGE_MARKER } from './fake-parent-change.js';

describe('changeParentBranch (fake parentChanged, G4)', () => {
  let t: ReturnType<typeof tempDir>;
  beforeEach(() => {
    t = tempDir();
  });
  afterEach(() => t.cleanup());

  /** A repo with the parent's branch `gx/r-s1` and the child's worktree on `gx/r-s2`, one task committed. */
  async function setUp() {
    const main = join(t.dir, 'main');
    writeFiles(main, { 'README.md': '# app\n' });
    await sh(['init', '--quiet', '-b', 'main'], main);
    await sh(['add', '-A'], main);
    await sh(['commit', '--quiet', '-m', 'base'], main);
    await sh(['branch', 'gx/r-s1'], main);
    const child = join(t.dir, 'child');
    await sh(['worktree', 'add', '--quiet', '-b', 'gx/r-s2', child, 'gx/r-s1'], main);
    writeFiles(child, { 'gx-fake/t2.md': '# child task\n' });
    await sh(['add', '-A'], child);
    await sh(['commit', '--quiet', '-m', 'task 2'], child);
    return { main, child };
  }

  it('moves the parent branch on with a conflicting commit, leaving the child as it was', async () => {
    const { main, child } = await setUp();
    const childHead = await sh(['rev-parse', 'HEAD'], child);
    const sha = await changeParentBranch(child, 1, 'gx-fake/t2.md');

    expect(await sh(['rev-parse', 'gx/r-s1'], main)).toBe(sha);
    expect(await sh(['show', `gx/r-s1:gx-fake/t2.md`], main)).toMatch(/Changed by slice 1/);
    expect(await sh(['show', `gx/r-s1:${PARENT_CHANGE_MARKER}`], main)).toMatch(/Slice 1 changed/);
    expect(await sh(['rev-parse', 'HEAD'], child)).toBe(childHead);
    expect(await sh(['status', '--porcelain'], child)).toBe('');
    // The temporary worktree is gone.
    expect((await sh(['worktree', 'list'], main)).split('\n')).toHaveLength(2);
    // The child no longer holds its parent's head.
    await expect(sh(['merge-base', '--is-ancestor', 'gx/r-s1', 'HEAD'], child)).rejects.toThrow();
  });

  it('conflicts with the child, and the fake resolver keeps the child’s side', async () => {
    const { child } = await setUp();
    await changeParentBranch(child, 1, 'gx-fake/t2.md');
    await expect(sh(['merge', '--quiet', '--no-edit', 'gx/r-s1'], child)).rejects.toThrow();
    await new FakeConflictResolver().resolve({
      repoDir: child,
      prd: '',
      conflictedFiles: ['gx-fake/t2.md'],
    });
    expect(readFileSync(join(child, 'gx-fake/t2.md'), 'utf8')).toBe('# child task\n');
    expect(readFileSync(join(child, PARENT_CHANGE_MARKER), 'utf8')).toMatch(/Slice 1 changed/);
    await sh(['merge-base', '--is-ancestor', 'gx/r-s1', 'HEAD'], child);
  });

  it('refuses a worktree that is not on a slice branch', async () => {
    const { main } = await setUp();
    await expect(changeParentBranch(main, 1, 'x.md')).rejects.toThrow(/Not a slice branch: main/);
  });
});

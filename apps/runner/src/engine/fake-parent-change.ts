import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from '../git.js';

/** The file the parent's extra commit adds besides the conflicting one. */
export const PARENT_CHANGE_MARKER = 'gx-fake/parent-changed.md';

/**
 * The fake scenario's `parentChanged` (G4): slice `parent`'s branch gets one more commit after
 * its child started, as if the parent changed: it adds `path` (the file the child's task just
 * committed, with other content, so merging conflicts) and `PARENT_CHANGE_MARKER`. `childDir` is
 * the child's worktree, on `<head>-s<child>`; the parent's branch is `<head>-s<parent>`. The
 * child's own branch and worktree are left as they are. Returns the parent branch's new head.
 *
 * Local to the child's repo: the parent's published branch and PR never get the commit, so G4
 * tests the child's merge with the conflict resolver, not how a parent's change reaches the child.
 */
export async function changeParentBranch(
  childDir: string,
  parent: number,
  path: string,
): Promise<string> {
  const head = (await git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: childDir })).trim();
  if (!/-s\d+$/.test(head)) throw new Error(`Not a slice branch: ${head}`);
  const branch = head.replace(/-s\d+$/, `-s${parent}`);
  const tmp = await mkdtemp(join(tmpdir(), 'gx-fake-parent-'));
  const dir = join(tmp, 'wt');
  try {
    await git(['worktree', 'add', '--quiet', '--detach', dir, `refs/heads/${branch}`], {
      cwd: childDir,
    });
    await mkdir(join(dir, 'gx-fake'), { recursive: true });
    await writeFile(join(dir, path), `# Changed by slice ${parent} after its child started\n`);
    await writeFile(join(dir, PARENT_CHANGE_MARKER), `# Slice ${parent} changed\n`);
    await git(['add', '--', path, PARENT_CHANGE_MARKER], { cwd: dir });
    await git(['commit', '--quiet', '-m', `Slice ${parent} changed after its child started`], {
      cwd: dir,
    });
    const sha = (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
    await git(['update-ref', `refs/heads/${branch}`, sha], { cwd: dir });
    return sha;
  } finally {
    await git(['worktree', 'remove', '--force', dir], { cwd: childDir }).catch(() => {});
    await rm(tmp, { recursive: true, force: true });
  }
}

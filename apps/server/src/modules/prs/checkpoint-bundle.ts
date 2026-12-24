import { spawn } from 'node:child_process';
import { mkdir, open, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Deps } from '../../deps.js';
import { fetchBundle, git, initRepo, tryGit } from './git.js';

/**
 * Makes a slice's code bundle from its checkpoint, for a slice whose sandbox was lost for good and
 * so never bundled its merged tasks (`failSlice`). The archive holds one full `git bundle` per repo
 * (the runner's `bundlePath`); the slice's branch is taken out of it and stored at `key` as the
 * runner's own `slice_bundle` is (`^<base> <branch>`), so publishing no longer needs the checkpoint.
 * Returns the key, or null when the branch changed nothing.
 */
export async function bundleFromCheckpoint(
  deps: Pick<Deps, 'store'>,
  input: {
    workRoot: string;
    checkpointKey: string;
    repo: { id: string; fullName: string; baseSha: string };
    /** The slice's branch in the bundle. */
    branch: string;
    /** Its ancestors' branches, nearest first: the first one in the bundle is what it stacks on. */
    parents: string[];
    key: string;
  },
): Promise<string | null> {
  const { repo, branch } = input;
  const archive = await deps.store.get(input.checkpointKey);
  if (!archive) throw new Error(`The checkpoint of ${repo.fullName} is missing (${input.checkpointKey})`);
  const dir = join(input.workRoot, `${repo.id}-checkpoint`);
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  const tar = join(dir, 'checkpoint.tar.gz');
  await writeFile(tar, archive);
  const all = join(dir, 'all.bundle');
  await extractFile(tar, `./bundles/${repo.id}.bundle`, all);

  const cwd = join(dir, 'repo');
  await initRepo(cwd);
  await fetchBundle(cwd, all, branch);
  await git(['branch', '--quiet', branch, 'refs/gx/bundle'], { cwd });
  let base = repo.baseSha;
  const heads = await git(['bundle', 'list-heads', all], { cwd });
  const parent = input.parents.find((p) => heads.includes(` refs/heads/${p}\n`));
  if (parent) base = await fetchBundle(cwd, all, parent);
  if ((await tryGit(['diff', '--quiet', base, branch], { cwd })) !== null) return null;

  const file = join(dir, 'slice.bundle');
  await git(['bundle', 'create', '--quiet', file, `^${repo.baseSha}`, branch], { cwd });
  await deps.store.put(input.key, await readFile(file));
  return input.key;
}

/**
 * Writes one file of the archive to `to`. The archive comes from a sandbox: its content is only
 * ever read from tar's output, so a link or a path in it can't reach the server's own files.
 */
async function extractFile(archive: string, name: string, to: string): Promise<void> {
  const out = await open(to, 'w');
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn('tar', ['-xzOf', archive, name], { stdio: ['ignore', out.fd, 'pipe'] });
      let err = '';
      child.stderr!.on('data', (c: Buffer) => (err += c.toString('utf8')));
      child.on('error', reject);
      child.on('close', (code) =>
        code === 0 ? resolve() : reject(new Error(`Reading ${name} from the checkpoint failed (${code}): ${err.trim().slice(0, 500)}`)),
      );
    });
  } finally {
    await out.close();
  }
}

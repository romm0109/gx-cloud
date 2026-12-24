import { mkdir, rm } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { RunnerContext } from '../context.js';
import { ReportedError } from '../errors.js';
import { git, GitError } from '../git.js';
import { log } from '../log.js';
import { repoDir } from '../repos.js';
import { progress } from '../progress.js';

/**
 * Clones every repo through the gateway's git proxy, at the run's base commit, on the run's
 * branch. Skipped when restoring the run's checkpoint (the work folder comes back with it).
 */
export async function clonePhase(ctx: RunnerContext): Promise<void> {
  // A replacement slice sandbox clones afresh: it restores only its slice's branches (`sliceRestorePhase`).
  if (ctx.config.restore && ctx.config.job !== 'slice') return;
  const base = ctx.env.GX_GIT_URL.replace(/\/+$/, '');
  for (const repo of ctx.config.repos) {
    const dir = repoDir(ctx, repo.fullName);
    progress(ctx, `Downloading ${repo.fullName}`);
    try {
      await rm(dir, { recursive: true, force: true });
      await mkdir(dirname(dir), { recursive: true });
      await git(
        [
          'clone',
          '--quiet',
          '--no-checkout',
          `${base}/${repo.fullName}.git`,
          dir,
        ],
        {
          network: true,
          token: ctx.env.GX_RUN_TOKEN,
          secrets: ctx.secrets,
        },
      );
      await git(['checkout', '--quiet', '-B', repo.headBranch, repo.baseSha], {
        cwd: dir,
        secrets: ctx.secrets,
      });
    } catch (err) {
      log.error('clone failed', { repo: repo.fullName, error: String(err) });
      ctx.api.emit({
        type: 'error',
        kind: 'ours',
        step: 'clone',
        cause: `Couldn't clone ${repo.fullName}.`,
        detail: cloneDetail(err),
      });
      throw new ReportedError(`Couldn't clone ${repo.fullName}.`, {
        cause: err,
        step: 'clone',
        detail: cloneDetail(err),
      });
    }
    log.info('cloned', { repo: repo.fullName, branch: repo.headBranch });
    ctx.api.emit({ type: 'clone_done', runRepoId: repo.runRepoId });
  }
}

/** The tail of git's (already redacted) stderr, so the alert names the real cause. */
function cloneDetail(err: unknown): string {
  const text = err instanceof GitError ? err.stderr : String(err);
  return text.trim().slice(-500);
}

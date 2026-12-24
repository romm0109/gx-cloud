import { git } from '../git.js';
import { log } from '../log.js';

export interface RepoSnapshot {
  repo: string;
  dir: string;
  /** Empty when the repo couldn't be read (not a git checkout): it is then left alone. */
  head: string;
  /** `git status --porcelain` before the planner: files already changed or untracked are not the planner's. */
  status: string[];
}

/** Records each repo's `HEAD` before the planner runs. */
export async function snapshotRepos(
  repos: { fullName: string; dir: string }[],
): Promise<RepoSnapshot[]> {
  return Promise.all(
    repos.map(async (r) => {
      let head = '';
      let status: string[] = [];
      try {
        head = (await git(['rev-parse', 'HEAD'], { cwd: r.dir })).trim();
        status = (await git(['status', '--porcelain'], { cwd: r.dir })).split('\n').filter(Boolean);
      } catch (err) {
        log.warn('could not record a repo’s HEAD before the planner', {
          agent: 'planner',
          repo: r.fullName,
          error: String(err),
        });
      }
      return { repo: r.fullName, dir: r.dir, head, status };
    }),
  );
}

/**
 * Defense in depth for the read-only planner: a repo with a dirty worktree or a moved `HEAD` is
 * reset to the snapshot (`reset --hard`, `clean -fd`; ignored files such as `node_modules` stay).
 * Returns the repos it had to reset.
 */
export async function restoreRepos(snapshot: RepoSnapshot[]): Promise<string[]> {
  const reset: string[] = [];
  for (const s of snapshot) {
    if (!s.head) continue;
    try {
      const status = (await git(['status', '--porcelain'], { cwd: s.dir }))
        .split('\n')
        .filter(Boolean);
      const head = (await git(['rev-parse', 'HEAD'], { cwd: s.dir })).trim();
      if (head === s.head && status.join('\n') === (s.status ?? []).join('\n')) continue;
      if ((s.status ?? []).length > 0) {
        // The repo had uncommitted changes before the planner: resetting would destroy them.
        log.warn('the planner may have changed a repo that already had uncommitted changes; left as is', {
          agent: 'planner',
          repo: s.repo,
          before: s.status,
          after: status,
        });
        continue;
      }
      const changed = head !== s.head ? [`HEAD ${s.head} -> ${head}`, ...status] : status;
      await git(['reset', '--hard', s.head], { cwd: s.dir });
      await git(['clean', '-fd'], { cwd: s.dir });
      log.warn('the planner changed a repo; it was reset', {
        agent: 'planner',
        repo: s.repo,
        changed,
      });
      reset.push(s.repo);
    } catch (err) {
      log.warn('could not check a repo after the planner', {
        agent: 'planner',
        repo: s.repo,
        error: String(err),
      });
    }
  }
  return reset;
}

import { join } from 'node:path';
import type { RunnerContext } from './context.js';

/**
 * Where a repo is cloned: `<workdir>/repos/<owner>/<repo>`. A GitLab project in nested groups has
 * them in one folder (`a/b/api` → `a~b/api`): always two levels, and `~` is in no group's path.
 */
export function repoDir(
  ctx: Pick<RunnerContext, 'workdir'>,
  fullName: string,
): string {
  const parts = fullName.split('/');
  if (parts.length < 2 || parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Invalid repo name: ${fullName}`);
  }
  const name = parts.pop()!;
  return join(ctx.workdir, 'repos', parts.join('~'), name);
}

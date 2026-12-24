import { join } from 'node:path';
import type { RunnerContext } from './context.js';

/** Where a repo is cloned: `<workdir>/repos/<owner>/<repo>`. */
export function repoDir(
  ctx: Pick<RunnerContext, 'workdir'>,
  fullName: string,
): string {
  const [owner, name] = fullName.split('/');
  if (!owner || !name || [owner, name].some((p) => p === '.' || p === '..')) {
    throw new Error(`Invalid repo name: ${fullName}`);
  }
  return join(ctx.workdir, 'repos', owner, name);
}

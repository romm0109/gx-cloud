import { readFileSync } from 'node:fs';

/**
 * The runner's package version, sent in `hello` (PRD R6). Read from the package's
 * `package.json`: `../package.json` is the same file from `src/` (tsx) and from `dist/` (the
 * image, where `pnpm deploy` keeps `package.json` next to `dist/`). `'unknown'` if it can't be read.
 */
export const RUNNER_VERSION: string = readVersion();

function readVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version?: unknown };
    return typeof pkg.version === 'string' && pkg.version.length > 0
      ? pkg.version
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

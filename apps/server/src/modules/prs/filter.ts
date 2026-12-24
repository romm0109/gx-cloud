import { listTree, readBlob, type TreeEntry } from './git.js';

/**
 * What may never reach a PR (PRD 7.10): installed dependencies, build output, env files, files
 * over 5 MB and files holding a test secret value. A file that is on the base unchanged is
 * never removed.
 */

export type RemovedReason =
  'dependencies' | 'build_output' | 'env_file' | 'too_large' | 'secret_value';

export interface RemovedFile {
  path: string;
  reason: RemovedReason;
}

export const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Shorter secret values aren't looked for (they'd match everywhere), as in `redact`. */
export const MIN_SECRET_LENGTH = 4;

const DEPENDENCY_DIRS = new Set([
  'node_modules',
  '.pnpm-store',
  '.venv',
  'venv',
  '__pycache__',
]);
const BUILD_DIRS = new Set([
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  'coverage',
  'target',
]);
/** Files that make a folder a package, so its `dist/` (etc.) is package-level build output. */
const PACKAGE_MANIFESTS = [
  'package.json',
  'Cargo.toml',
  'pyproject.toml',
  'setup.py',
  'go.mod',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'composer.json',
  'Gemfile',
];

function isDependency(segments: string[]): boolean {
  const dirs = segments.slice(0, -1);
  return dirs.some(
    (s, i) =>
      DEPENDENCY_DIRS.has(s) || (s === 'vendor' && dirs[i + 1] === 'bundle'),
  );
}

function isEnvFile(name: string): boolean {
  return name === '.env' || name.startsWith('.env.');
}

/**
 * Builds the rules' view of the trees: which folders are packages (have a manifest) and which
 * folders are tracked on the base.
 */
function treeFacts(head: TreeEntry[], base: TreeEntry[]) {
  const packageDirs = new Set<string>(['']);
  for (const e of [...head, ...base]) {
    const i = e.path.lastIndexOf('/');
    const name = e.path.slice(i + 1);
    if (PACKAGE_MANIFESTS.includes(name))
      packageDirs.add(i < 0 ? '' : e.path.slice(0, i));
  }
  const baseDirs = new Set<string>();
  for (const e of base) {
    const parts = e.path.split('/');
    for (let i = 1; i < parts.length; i++)
      baseDirs.add(parts.slice(0, i).join('/'));
  }
  return { packageDirs, baseDirs };
}

function isBuildOutput(
  segments: string[],
  facts: ReturnType<typeof treeFacts>,
): boolean {
  const name = segments.at(-1)!;
  if (name.endsWith('.tsbuildinfo')) return true;
  for (let i = 0; i < segments.length - 1; i++) {
    if (!BUILD_DIRS.has(segments[i]!)) continue;
    const parent = segments.slice(0, i).join('/');
    const dir = segments.slice(0, i + 1).join('/');
    if (facts.packageDirs.has(parent) && !facts.baseDirs.has(dir)) return true;
  }
  return false;
}

/** The secret values worth looking for. */
export function secretNeedles(secrets: string[]): Buffer[] {
  return [...new Set(secrets)]
    .filter((s) => s.length >= MIN_SECRET_LENGTH)
    .map((s) => Buffer.from(s, 'utf8'));
}

/**
 * The files of `head` to remove, given the base's tree. `read` gives a blob's content (only
 * read for files that pass the other rules). The secret match is exact: case and bytes.
 */
export async function filterEntries(
  head: TreeEntry[],
  base: TreeEntry[],
  secrets: string[],
  read: (sha: string) => Promise<Buffer>,
): Promise<RemovedFile[]> {
  const onBase = new Map(base.map((e) => [e.path, e.sha]));
  const facts = treeFacts(head, base);
  const needles = secretNeedles(secrets);
  const removed: RemovedFile[] = [];
  for (const e of head) {
    if (e.type !== 'blob') continue;
    if (onBase.get(e.path) === e.sha) continue;
    const segments = e.path.split('/');
    let reason: RemovedReason | null = null;
    if (isDependency(segments)) reason = 'dependencies';
    else if (isBuildOutput(segments, facts)) reason = 'build_output';
    else if (isEnvFile(segments.at(-1)!)) reason = 'env_file';
    else if (e.size > MAX_FILE_BYTES) reason = 'too_large';
    else if (needles.length > 0) {
      const content = await read(e.sha);
      if (needles.some((n) => content.includes(n))) reason = 'secret_value';
    }
    if (reason) removed.push({ path: e.path, reason });
  }
  return removed;
}

/** `filterEntries` on two commits of the repo at `cwd`. Also returns the base's entries. */
export async function filterTree(
  cwd: string,
  input: { head: string; base: string; secrets: string[] },
): Promise<{ removed: RemovedFile[]; base: TreeEntry[] }> {
  const [head, base] = await Promise.all([
    listTree(cwd, input.head),
    listTree(cwd, input.base),
  ]);
  const removed = await filterEntries(head, base, input.secrets, (sha) =>
    readBlob(cwd, sha),
  );
  return { removed, base };
}

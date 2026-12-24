import semver from 'semver';

/** The language runtimes the runner picks a version of for each repo. */
export type Runtime = 'node' | 'python' | 'java' | 'ruby';
export const RUNTIMES: readonly Runtime[] = ['node', 'python', 'java', 'ruby'];

/** How the user names a runtime (`.gx/setup.json`, the summary line). */
export const RUNTIME_NAMES: Record<Runtime, string> = {
  node: 'Node',
  python: 'Python',
  java: 'Java',
  ruby: 'Ruby',
};

/** A version the sandbox has: `path` is its install folder, null for the one already on PATH. */
export interface InstalledVersion {
  version: string;
  path: string | null;
}

/** What a repo asks for: a version or range as written, and the file that says so. */
export interface Wanted {
  runtime: Runtime;
  spec: string;
  source: string;
}

/**
 * A request in semver terms: a range, or `lts` (Node's even majors). Null when it can't be read
 * (an alias we don't know, another Python implementation): the runtime keeps its default.
 */
export type Request = { kind: 'range'; range: string } | { kind: 'lts' };

/** nvm's names for Node LTS lines (`lts/iron`). */
const NODE_LTS_NAMES: Record<string, number> = {
  argon: 4,
  boron: 6,
  carbon: 8,
  dubnium: 10,
  erbium: 12,
  fermium: 14,
  gallium: 16,
  hydrogen: 18,
  iron: 20,
  jod: 22,
  krypton: 24,
};

/** `21`, `temurin-21.0.2`, `21.0.2-tem` (SDKMAN!), `1.8` (Java 8): the major. */
function javaMajor(spec: string): number | null {
  const s = spec.trim().toLowerCase();
  const legacy = /^1\.(\d+)/.exec(s);
  if (legacy) return Number(legacy[1]);
  const m = /(\d+)/.exec(s);
  return m ? Number(m[1]) : null;
}

/**
 * PEP 440 (`>=3.9,<3.13`, `~=3.10`, `==3.11.*`) and Ruby's `~>` in semver terms. Clauses semver
 * has no word for (`!=`) are dropped: they only narrow a range we match against a few versions.
 */
function pessimistic(op: string, v: string): string {
  const parts = v.split('.');
  if (parts.length < 2) return `>=${v}`;
  if (op === '~=' || parts.length >= 3) {
    // ~=3.10 (PEP 440) and ~> 3.2 (Ruby): >=3.10 <4. ~=3.10.1 and ~> 3.2.1: >=3.10.1 <3.11.
    const fixed = parts.slice(0, -1);
    const last = fixed.length - 1;
    fixed[last] = String(Number(fixed[last]) + 1);
    return `>=${v} <${fixed.join('.')}`;
  }
  return `>=${v} <${Number(parts[0]) + 1}`;
}

function pythonRubyRange(spec: string): string {
  return spec
    .split(',')
    .map((clause) => clause.trim())
    .filter((clause) => clause && !clause.startsWith('!='))
    .map((clause) => {
      const m = /^(~=|~>|===|==|>=|<=|>|<|\^|~)?\s*(.+)$/.exec(clause);
      if (!m) return clause;
      const [, op = '', v] = m;
      if (op === '~=' || op === '~>') return pessimistic(op, v);
      if (op === '==' || op === '===') return v.replace(/\.\*$/, '.x');
      return `${op}${v}`;
    })
    .join(' ');
}

/** What `spec` asks of `runtime`, or null when it can't be read. */
export function parseRequest(runtime: Runtime, spec: string): Request | null {
  let s = spec.trim().replace(/^["']|["']$/g, '');
  if (!s) return null;
  if (runtime === 'java') {
    const major = javaMajor(s);
    return major ? { kind: 'range', range: `${major}.x` } : null;
  }
  if (runtime === 'node') {
    const lower = s.toLowerCase();
    if (lower === 'lts' || lower === 'lts/*' || lower === 'lts/latest')
      return { kind: 'lts' };
    if (lower.startsWith('lts/')) {
      const major = NODE_LTS_NAMES[lower.slice(4)];
      return major ? { kind: 'range', range: `${major}.x` } : null;
    }
    if (['node', 'latest', 'stable', 'current', '*'].includes(lower))
      return { kind: 'range', range: '*' };
    s = s.replace(/^(nodejs-|node-)/i, '');
  }
  if (runtime === 'python') {
    // Another implementation (pypy, graalpy) isn't CPython: keep the default.
    if (/^(pypy|graalpy|jython|ironpython|micropython|anaconda|miniconda)/i.test(s))
      return null;
    s = s.replace(/^(cpython-|python-)/i, '');
    // `3.12t` (free-threaded) and `3.12.1+20240107` builds: the version is what matters here.
    s = s.replace(/^(\d+(?:\.\d+)*)t$/, '$1').replace(/\+.*$/, '');
  }
  if (runtime === 'ruby') {
    if (/^(jruby|truffleruby|mruby)/i.test(s)) return null;
    s = s.replace(/^ruby-/i, '');
  }
  if (runtime === 'python' || runtime === 'ruby') s = pythonRubyRange(s);
  s = s.replace(/(^|\s)v(?=\d)/g, '$1');
  const range = semver.validRange(s, { loose: true });
  return range ? { kind: 'range', range: s } : null;
}

/** A version's number for comparing: `temurin-21.0.5+11.0.LTS` is 21.0.5, `3.12` is 3.12.0. */
export function versionNumber(version: string): semver.SemVer | null {
  const s = version.replace(/^[a-z][a-z0-9.]*-(?=\d)/i, '');
  return semver.coerce(s, { loose: true });
}

function satisfies(version: string, request: Request): boolean {
  const n = versionNumber(version);
  if (!n) return false;
  if (request.kind === 'lts') return n.major % 2 === 0;
  return semver.satisfies(n, request.range, {
    loose: true,
    includePrerelease: false,
  });
}

/**
 * The version to use: the default when it satisfies the request (the image's tested choice), else
 * the newest one the sandbox has that does, else null (download one). `lts` takes the newest
 * even major the sandbox has.
 */
export function pickVersion(
  request: Request,
  installed: InstalledVersion[],
  fallback: InstalledVersion | null,
): InstalledVersion | null {
  if (request.kind === 'range' && fallback && satisfies(fallback.version, request))
    return fallback;
  const matching = installed
    .filter((v) => satisfies(v.version, request))
    .sort((a, b) =>
      semver.rcompare(versionNumber(a.version)!, versionNumber(b.version)!),
    );
  return matching[0] ?? null;
}

/**
 * What to ask the version manager to download when the sandbox has no match: `20` for Node,
 * `3.9` for Python and Ruby, `temurin-17` for Java, an exact version when one is named. Null when
 * the request names no version to start from (a range open at the bottom, like `<16`).
 */
export function downloadSpec(runtime: Runtime, request: Request): string | null {
  if (request.kind === 'lts') return runtime === 'node' ? 'lts' : null;
  if (request.range === '*') return 'latest';
  const exact = semver.valid(semver.clean(request.range, { loose: true }) ?? '');
  const min = exact
    ? semver.parse(exact)
    : semver.minVersion(request.range, { loose: true });
  if (!min || (min.major === 0 && min.minor === 0 && min.patch === 0))
    return null;
  if (runtime === 'java') return `temurin-${min.major}`;
  if (exact) return exact;
  if (runtime === 'node') return String(min.major);
  return `${min.major}.${min.minor}`;
}

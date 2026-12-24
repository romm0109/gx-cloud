import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { RUNTIMES, type Runtime, type Wanted } from './versions.js';

/**
 * Which runtime versions a repo asks for, read from the files version managers and build tools
 * use (as Railpack and Nixpacks do). Most repos name none: they get the image's default, and
 * `usedRuntimes` only says which languages the repo uses, for the summary line.
 */

/** A repo file's text, or null when it's missing (or too big to be a version file). */
export type ReadRepoFile = (path: string) => Promise<string | null>;

const MAX_BYTES = 1_000_000;

export function repoFileReader(dir: string): ReadRepoFile {
  return async (path) => {
    try {
      const text = await readFile(join(dir, path), 'utf8');
      return text.length > MAX_BYTES ? null : text;
    } catch {
      return null;
    }
  };
}

/** The first line that isn't empty or a comment. */
function firstLine(text: string | null): string | null {
  if (text == null) return null;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    if (line) return line.split(/\s+/)[0];
  }
  return null;
}

/** `.tool-versions` (asdf, mise): the first version on the line of any of `names`. */
function toolVersions(text: string | null, names: string[]): string | null {
  if (text == null) return null;
  for (const raw of text.split('\n')) {
    const [name, version] = raw.replace(/#.*$/, '').trim().split(/\s+/);
    if (name && version && names.includes(name)) return version;
  }
  return null;
}

/** A TOML file's section, as the lines between `[name]` and the next header. */
function tomlSection(text: string | null, name: string): string | null {
  if (text == null) return null;
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l.trim() === `[${name}]`);
  if (start < 0) return null;
  const end = lines.findIndex((l, i) => i > start && /^\s*\[/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).join('\n');
}

/** A string key of a TOML section: `key = "v"`, `key = ["v", …]` or `key = { version = "v" }`. */
function tomlString(section: string | null, keys: string[]): string | null {
  if (section == null) return null;
  for (const key of keys) {
    const quoted = key.includes('.') || key.includes('-') ? `"?${key.replace(/\./g, '\\.')}"?` : key;
    const re = new RegExp(
      `^\\s*${quoted}\\s*=\\s*(?:\\[\\s*|\\{[^}]*?version\\s*=\\s*)?["']([^"']+)["']`,
      'm',
    );
    const m = re.exec(section);
    if (m) return m[1].trim();
  }
  return null;
}

function json(text: string | null): Record<string, unknown> | null {
  if (text == null) return null;
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v)
      ? (v as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/** `devEngines.runtime` (an object or a list): the version of the entry named `node`. */
function devEnginesNode(pkg: Record<string, unknown> | null): string | null {
  const dev = pkg?.devEngines as { runtime?: unknown } | undefined;
  const list = Array.isArray(dev?.runtime) ? dev.runtime : [dev?.runtime];
  for (const entry of list) {
    const e = entry as { name?: unknown; version?: unknown } | undefined;
    if (e?.name === 'node') return str(e.version);
  }
  return null;
}

type Finder = (read: ReadRepoFile) => Promise<[spec: string, source: string] | null>;

/** Tries each file in order; the first that names a version wins. */
function first(
  ...tries: [source: string, (read: ReadRepoFile) => Promise<string | null>][]
): Finder {
  return async (read) => {
    for (const [source, get] of tries) {
      const spec = await get(read);
      if (spec) return [spec, source];
    }
    return null;
  };
}

const MISE_FILES = ['mise.toml', '.mise.toml', '.config/mise.toml', 'mise/config.toml'];

/** `[tools]` of a mise config, the first file that names the tool. */
function miseTool(names: string[]): [string, (read: ReadRepoFile) => Promise<string | null>][] {
  return MISE_FILES.map((file) => [
    file,
    async (read) => tomlString(tomlSection(await read(file), 'tools'), names),
  ]);
}

const FINDERS: Record<Runtime, Finder> = {
  node: first(
    ['.nvmrc', async (read) => firstLine(await read('.nvmrc'))],
    ['.node-version', async (read) => firstLine(await read('.node-version'))],
    ['.tool-versions', async (read) => toolVersions(await read('.tool-versions'), ['nodejs', 'node'])],
    ...miseTool(['node', 'nodejs']),
    ['package.json devEngines', async (read) => devEnginesNode(json(await read('package.json')))],
    ['package.json volta', async (read) => str((json(await read('package.json'))?.volta as { node?: unknown } | undefined)?.node)],
    ['package.json engines', async (read) => str((json(await read('package.json'))?.engines as { node?: unknown } | undefined)?.node)],
  ),
  python: first(
    ['.python-version', async (read) => firstLine(await read('.python-version'))],
    ['.tool-versions', async (read) => toolVersions(await read('.tool-versions'), ['python'])],
    ...miseTool(['python']),
    ['runtime.txt', async (read) => {
      const line = firstLine(await read('runtime.txt'));
      return line && /^python-/i.test(line) ? line : null;
    }],
    ['pyproject.toml', async (read) => {
      const text = await read('pyproject.toml');
      return (
        tomlString(tomlSection(text, 'project'), ['requires-python']) ??
        tomlString(tomlSection(text, 'tool.poetry.dependencies'), ['python'])
      );
    }],
    ['Pipfile', async (read) => {
      const section = tomlSection(await read('Pipfile'), 'requires');
      return tomlString(section, ['python_full_version', 'python_version']);
    }],
  ),
  java: first(
    ['.java-version', async (read) => firstLine(await read('.java-version'))],
    ['.tool-versions', async (read) => toolVersions(await read('.tool-versions'), ['java'])],
    ...miseTool(['java']),
    ['.sdkmanrc', async (read) => {
      const m = /^\s*java\s*=\s*(\S+)/m.exec((await read('.sdkmanrc')) ?? '');
      return m ? m[1] : null;
    }],
    ['pom.xml', async (read) => {
      const text = (await read('pom.xml')) ?? '';
      for (const tag of ['maven.compiler.release', 'java.version', 'maven.compiler.source', 'maven.compiler.target']) {
        const m = new RegExp(`<${tag.replace(/\./g, '\\.')}>\\s*([0-9.]+)\\s*</`).exec(text);
        if (m) return m[1];
      }
      return null;
    }],
    ['build.gradle', async (read) => {
      for (const file of ['build.gradle.kts', 'build.gradle']) {
        const text = (await read(file)) ?? '';
        const m =
          /JavaLanguageVersion\.of\(\s*["']?(\d+)/.exec(text) ??
          /JavaVersion\.VERSION_(?:1_)?(\d+)/.exec(text) ??
          /(?:source|target)Compatibility\s*=\s*["']?(?:1\.)?(\d+)/.exec(text);
        if (m) return m[1];
      }
      return null;
    }],
  ),
  ruby: first(
    ['.ruby-version', async (read) => firstLine(await read('.ruby-version'))],
    ['.tool-versions', async (read) => toolVersions(await read('.tool-versions'), ['ruby'])],
    ...miseTool(['ruby']),
    ['Gemfile', async (read) => {
      const m = /^\s*ruby\s+["']([^"']+)["']/m.exec((await read('Gemfile')) ?? '');
      return m ? m[1] : null;
    }],
  ),
};

/** The files that show a repo uses a language, even when they name no version. */
const MARKERS: Record<Runtime, string[]> = {
  node: ['package.json'],
  python: ['pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg', 'Pipfile', 'uv.lock', 'poetry.lock'],
  java: ['pom.xml', 'build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts', 'gradlew', 'mvnw'],
  ruby: ['Gemfile'],
};

/**
 * The versions a repo asks for: `.gx/setup.json`'s `runtime` first (the user's word), then its
 * files. A runtime nothing names is left out: it keeps the image's default.
 */
export async function detectRuntimes(
  read: ReadRepoFile,
  explicit: Record<string, string>,
): Promise<Wanted[]> {
  const wanted: Wanted[] = [];
  for (const runtime of RUNTIMES) {
    const own = str(explicit[runtime]) ?? (runtime === 'node' ? str(explicit.nodejs) : null);
    if (own) {
      wanted.push({ runtime, spec: own, source: '.gx/setup.json' });
      continue;
    }
    const found = await FINDERS[runtime](read);
    if (found) wanted.push({ runtime, spec: found[0], source: found[1] });
  }
  return wanted;
}

/** The languages the repo uses: those it names a version of, or has a marker file of. */
export async function usedRuntimes(
  read: ReadRepoFile,
  wanted: Wanted[],
): Promise<Runtime[]> {
  const used = new Set(wanted.map((w) => w.runtime));
  for (const runtime of RUNTIMES) {
    if (used.has(runtime)) continue;
    for (const file of MARKERS[runtime])
      if ((await read(file)) != null) {
        used.add(runtime);
        break;
      }
  }
  return RUNTIMES.filter((r) => used.has(r));
}

/** `packageManager` in package.json (`pnpm@9.1.0`), for corepack to fetch before install. */
export async function packageManagerOf(read: ReadRepoFile): Promise<string | null> {
  const pm = str(json(await read('package.json'))?.packageManager);
  return pm && /^(pnpm|yarn|npm)@/.test(pm) ? pm : null;
}

import { describe, expect, it } from 'vitest';
import {
  detectRuntimes,
  packageManagerOf,
  usedRuntimes,
  type ReadRepoFile,
} from './detect.js';

const repo = (files: Record<string, string>): ReadRepoFile => async (path) =>
  files[path] ?? null;

describe('detectRuntimes', () => {
  it('finds nothing in a repo that names no version', async () => {
    expect(await detectRuntimes(repo({ 'package.json': '{"name":"app"}' }), {})).toEqual([]);
    expect(await detectRuntimes(repo({}), {})).toEqual([]);
  });

  it('reads the version files, the first one found winning', async () => {
    const files = repo({
      '.nvmrc': '# comment\nv20.11.1\n',
      'package.json': JSON.stringify({ engines: { node: '>=18' } }),
      '.python-version': '3.11\n3.12\n',
      '.java-version': '17',
      '.ruby-version': 'ruby-3.2.2',
    });
    expect(await detectRuntimes(files, {})).toEqual([
      { runtime: 'node', spec: 'v20.11.1', source: '.nvmrc' },
      { runtime: 'python', spec: '3.11', source: '.python-version' },
      { runtime: 'java', spec: '17', source: '.java-version' },
      { runtime: 'ruby', spec: 'ruby-3.2.2', source: '.ruby-version' },
    ]);
  });

  it('takes .gx/setup.json’s runtime over the repo’s files', async () => {
    const files = repo({ '.nvmrc': '18' });
    expect(await detectRuntimes(files, { node: '22', python: '3.13' })).toEqual([
      { runtime: 'node', spec: '22', source: '.gx/setup.json' },
      { runtime: 'python', spec: '3.13', source: '.gx/setup.json' },
    ]);
  });

  it('reads .tool-versions and mise.toml', async () => {
    const files = repo({
      '.tool-versions': 'nodejs 20.1.0\ngolang 1.22\n',
      'mise.toml': '[env]\nX = "1"\n[tools]\npython = ["3.12", "3.11"]\njava = { version = "temurin-21" }\n',
    });
    expect(await detectRuntimes(files, {})).toEqual([
      { runtime: 'node', spec: '20.1.0', source: '.tool-versions' },
      { runtime: 'python', spec: '3.12', source: 'mise.toml' },
      { runtime: 'java', spec: 'temurin-21', source: 'mise.toml' },
    ]);
  });

  it('reads package.json’s devEngines, volta and engines, in that order', async () => {
    const pkg = (o: object) => repo({ 'package.json': JSON.stringify(o) });
    expect(
      await detectRuntimes(
        pkg({
          devEngines: { runtime: [{ name: 'bun' }, { name: 'node', version: '^22' }] },
          engines: { node: '>=18' },
        }),
        {},
      ),
    ).toEqual([{ runtime: 'node', spec: '^22', source: 'package.json devEngines' }]);
    expect(await detectRuntimes(pkg({ volta: { node: '20.9.0' } }), {})).toEqual([
      { runtime: 'node', spec: '20.9.0', source: 'package.json volta' },
    ]);
    expect(await detectRuntimes(pkg({ engines: { node: '>=18 <21' } }), {})).toEqual([
      { runtime: 'node', spec: '>=18 <21', source: 'package.json engines' },
    ]);
  });

  it('reads Python from pyproject.toml, runtime.txt and Pipfile', async () => {
    expect(
      await detectRuntimes(
        repo({ 'pyproject.toml': '[project]\nname = "x"\nrequires-python = ">=3.10"\n[tool.ruff]\n' }),
        {},
      ),
    ).toEqual([{ runtime: 'python', spec: '>=3.10', source: 'pyproject.toml' }]);
    expect(
      await detectRuntimes(
        repo({ 'pyproject.toml': '[tool.poetry.dependencies]\npython = "^3.11"\n' }),
        {},
      ),
    ).toEqual([{ runtime: 'python', spec: '^3.11', source: 'pyproject.toml' }]);
    expect(await detectRuntimes(repo({ 'runtime.txt': 'python-3.11.4\n' }), {})).toEqual([
      { runtime: 'python', spec: 'python-3.11.4', source: 'runtime.txt' },
    ]);
    expect(
      await detectRuntimes(repo({ Pipfile: '[requires]\npython_version = "3.9"\n' }), {}),
    ).toEqual([{ runtime: 'python', spec: '3.9', source: 'Pipfile' }]);
  });

  it('reads Java from .sdkmanrc, pom.xml and Gradle builds', async () => {
    expect(await detectRuntimes(repo({ '.sdkmanrc': 'java=21.0.2-tem\n' }), {})).toEqual([
      { runtime: 'java', spec: '21.0.2-tem', source: '.sdkmanrc' },
    ]);
    expect(
      await detectRuntimes(
        repo({ 'pom.xml': '<properties><java.version>17</java.version></properties>' }),
        {},
      ),
    ).toEqual([{ runtime: 'java', spec: '17', source: 'pom.xml' }]);
    expect(
      await detectRuntimes(
        repo({
          'build.gradle.kts': 'java { toolchain { languageVersion = JavaLanguageVersion.of(21) } }',
        }),
        {},
      ),
    ).toEqual([{ runtime: 'java', spec: '21', source: 'build.gradle' }]);
    expect(
      await detectRuntimes(repo({ 'build.gradle': "sourceCompatibility = '1.8'" }), {}),
    ).toEqual([{ runtime: 'java', spec: '8', source: 'build.gradle' }]);
  });

  it('reads Ruby from the Gemfile', async () => {
    expect(
      await detectRuntimes(repo({ Gemfile: "source 'https://rubygems.org'\nruby '~> 3.2'\n" }), {}),
    ).toEqual([{ runtime: 'ruby', spec: '~> 3.2', source: 'Gemfile' }]);
  });

  it('ignores a package.json that isn’t JSON', async () => {
    expect(await detectRuntimes(repo({ 'package.json': '{ nope' }), {})).toEqual([]);
  });
});

describe('usedRuntimes', () => {
  it('lists the languages a repo uses from its files, without any version file', async () => {
    const files = repo({ 'package.json': '{}', 'requirements.txt': 'flask\n', gradlew: '' });
    expect(await usedRuntimes(files, [])).toEqual(['node', 'python', 'java']);
  });

  it('includes a runtime the repo names a version of', async () => {
    expect(
      await usedRuntimes(repo({}), [{ runtime: 'ruby', spec: '3.3', source: '.ruby-version' }]),
    ).toEqual(['ruby']);
  });

  it('is empty for a repo with no language files (docs, Go, Rust)', async () => {
    expect(await usedRuntimes(repo({ 'go.mod': 'module x', 'README.md': '' }), [])).toEqual([]);
  });
});

describe('packageManagerOf', () => {
  it('reads packageManager when it names npm, pnpm or yarn', async () => {
    expect(
      await packageManagerOf(repo({ 'package.json': '{"packageManager":"pnpm@9.1.0+sha512.abc"}' })),
    ).toBe('pnpm@9.1.0+sha512.abc');
    expect(await packageManagerOf(repo({ 'package.json': '{"packageManager":"bun@1.2.0"}' }))).toBeNull();
    expect(await packageManagerOf(repo({ 'package.json': '{}' }))).toBeNull();
    expect(await packageManagerOf(repo({}))).toBeNull();
  });
});

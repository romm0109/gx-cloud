import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { SetupSpec } from '@graph-execution-cloud/contracts';
import { scenarioMissingSecret, scenarioPhaseDelay, type FakeScenario } from './scenario.js';
import type { SetupAgent } from './types.js';

/** Deterministic setup agent: reads `package.json` scripts and dependencies. */
export class FakeSetupAgent implements SetupAgent {
  constructor(private readonly scenario: FakeScenario | null = null) {}

  /** The scenario's `baselineFailingTests`, reported as baseline failures. */
  scriptedBaseline(): string[] {
    return this.scenario?.baselineFailingTests ?? [];
  }

  /** The scenario's `setup.fail`: an install that fails with that command and output, every try. */
  scriptedFailure(): { command: string; output: string } | null {
    return this.scenario?.setup?.fail ?? null;
  }

  /**
   * With `"setup": { "missingSecret": "NAME" }` the spec names that test secret, so the
   * baseline tests can't run unless the repo has it.
   */
  async detect(repoDir: string): Promise<SetupSpec> {
    // `slowPhase: setup`: the run stays in setup a while.
    const delay = scenarioPhaseDelay(this.scenario, 'setup');
    if (delay > 0) await new Promise((r) => setTimeout(r, delay));
    const missing = scenarioMissingSecret(this.scenario);
    const secrets = missing ? [missing] : [];
    let pkg: {
      scripts?: Record<string, unknown>;
      dependencies?: object;
      devDependencies?: object;
    };
    try {
      pkg = JSON.parse(await readFile(join(repoDir, 'package.json'), 'utf8'));
    } catch {
      return SetupSpec.parse({ secrets });
    }
    const scripts = pkg.scripts ?? {};
    const has = (name: string) => typeof scripts[name] === 'string';
    const hasDeps =
      Object.keys(pkg.dependencies ?? {}).length > 0 ||
      Object.keys(pkg.devDependencies ?? {}).length > 0;
    return SetupSpec.parse({
      install: hasDeps ? ['npm install --no-audit --no-fund'] : [],
      build: has('build') ? ['npm run build'] : [],
      lint: has('lint') ? ['npm run lint'] : [],
      test: has('test') ? ['npm test'] : [],
      secrets,
    });
  }
}

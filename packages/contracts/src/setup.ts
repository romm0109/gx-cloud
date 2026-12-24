import { z } from 'zod';

/**
 * How to set up and check a repo. The format of `.gx/setup.json` and of the saved setup
 * (`repo_setups.spec`). Commands always run in the order install, build, lint, test.
 */
export const SetupSpec = z.object({
  /**
   * Versions to use, by runtime (`node`, `python`, `java`, `ruby`), e.g. `{ "node": "20" }`. Takes
   * the place of the repo's own version files (.nvmrc, .python-version, ...); a runtime named in
   * neither gets the sandbox's default.
   */
  runtime: z.record(z.string(), z.string()).default({}),
  install: z.array(z.string()).default([]),
  build: z.array(z.string()).default([]),
  lint: z.array(z.string()).default([]),
  test: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  /** Names of test secrets only, never values. */
  secrets: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).default([]),
});
export type SetupSpec = z.infer<typeof SetupSpec>;

/**
 * A test (or a whole test command, when the runner can't split its output) that already failed
 * on the untouched repo. A validation run passes when it fails nothing outside these.
 * `secrets`: the test secrets that would enable it, when it was skipped for lack of them.
 */
export const BaselineFailure = z.object({
  name: z.string().min(1).max(500),
  secrets: z.array(z.string().regex(/^[A-Z_][A-Z0-9_]*$/)).default([]),
});
export type BaselineFailure = z.infer<typeof BaselineFailure>;

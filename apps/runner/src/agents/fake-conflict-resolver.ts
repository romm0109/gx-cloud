import { git } from '../git.js';
import type { FakeScenario } from './scenario.js';
import type { ConflictResolver } from './types.js';

/**
 * Deterministic conflict resolver: keeps the run's side of every conflicted file
 * (`git checkout --ours`), then commits the merge. `"baseConflict": "unresolvable"` makes it fail.
 */
export class FakeConflictResolver implements ConflictResolver {
  constructor(private readonly scenario: FakeScenario | null = null) {}

  async resolve(input: {
    repoDir: string;
    prd: string;
    conflictedFiles: string[];
  }): Promise<void> {
    if (this.scenario?.baseConflict === 'unresolvable') {
      throw new Error(
        `Couldn't resolve the conflicts in ${input.conflictedFiles.join(', ')}`,
      );
    }
    const cwd = input.repoDir;
    for (const file of input.conflictedFiles) {
      // A file the run deleted has no "ours" version: keep it deleted.
      const kept = await git(['checkout', '--ours', '--', file], { cwd }).then(
        () => true,
        () => false,
      );
      if (kept) await git(['add', '--', file], { cwd });
      else
        await git(
          ['rm', '--quiet', '--cached', '--ignore-unmatch', '--', file],
          { cwd },
        );
    }
    await git(['commit', '--quiet', '--no-edit'], { cwd });
  }
}

/** The resolver of `ENGINE=fake` runs (no model there): the production wiring never builds the class itself. */
export const fakeResolver = (scenario: FakeScenario | null): ConflictResolver =>
  new FakeConflictResolver(scenario);

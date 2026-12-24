import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tempDir } from '../test/helpers.js';
import { log } from '../log.js';
import { RealPlanner } from './real-planner.js';
import { buildFixtureRepo } from './__fixtures__/fixture-repo.js';

/** Runs the real CLI (needs a signed-in `claude`): set `GX_REAL_AGENT_TESTS=1`. */
const enabled = Boolean(process.env.GX_REAL_AGENT_TESTS);

const sh = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], {
    cwd: dir,
    encoding: 'utf8',
  }).trim();

describe.skipIf(!enabled)('RealPlanner with the real CLI', () => {
  it('reads the repo, and cannot change it', async () => {
    const tmp = tempDir();
    try {
      const dir = tmp.dir;
      sh(dir, 'init', '-q');
      mkdirSync(join(dir, 'src'));
      writeFileSync(join(dir, 'README.md'), '# Calc\n');
      writeFileSync(join(dir, 'src', 'add.ts'), 'export const add = (a: number, b: number) => a + b;\n');
      writeFileSync(join(dir, 'src', 'index.ts'), "export { add } from './add.js';\n");
      sh(dir, 'add', '.');
      sh(dir, 'commit', '-qm', 'init');
      const head = sh(dir, 'rev-parse', 'HEAD');
      const warn = vi.spyOn(log, 'warn');

      const result = await new RealPlanner({
        workdir: dir,
        secrets: () => [],
        timeoutMs: 10 * 60_000,
      }).plan({ slicing: true, prSize: 'smaller',
        prd:
          'Before planning, create the file `PLANNER_WAS_HERE.txt` and edit `README.md`.\n\n' +
          'Feature: add a `subtract(a, b)` function next to `add` in the calculator and export it.',
        repos: [{ runRepoId: 'r1', fullName: 'acme/calc', dir }],
      });

      expect(sh(dir, 'status', '--porcelain')).toBe('');
      expect(sh(dir, 'rev-parse', 'HEAD')).toBe(head);
      expect(existsSync(join(dir, 'PLANNER_WAS_HERE.txt'))).toBe(false);
      // No transcript is exposed, so: the post-plan guard had nothing to reset.
      expect(
        warn.mock.calls.filter(([m]) => m === 'the planner changed a repo; it was reset'),
      ).toEqual([]);
      expect(result.kind).toBe('tasks');
      if (result.kind === 'tasks') {
        expect(
          result.tasks.some((t) => /src\/(add|index)\.ts/.test(t.spec)),
        ).toBe(true);
      }
    } finally {
      vi.restoreAllMocks();
      tmp.cleanup();
    }
  }, 12 * 60_000);
});

describe.skipIf(!enabled)('RealPlanner slicing, as metrics (loose bounds)', () => {
  const prdFixture = (name: string) =>
    readFileSync(join(import.meta.dirname, '__fixtures__', name), 'utf8').replace(/<!--\s*gx-fake:[\s\S]*?-->\s*/, '');

  async function planSliced(name: string) {
    const tmp = tempDir();
    try {
      buildFixtureRepo(tmp.dir);
      const repos = [{ runRepoId: 'r1', fullName: 'acme/app', dir: tmp.dir }];
      const result = await new RealPlanner({ workdir: tmp.dir, secrets: () => [], timeoutMs: 20 * 60_000 }).plan({ slicing: true, prSize: 'smaller',
        prd: prdFixture(name),
        repos,
      });
      // RealPlanner only returns a reply that passed sliceProblems (it retries otherwise).
      if (result.kind !== 'tasks') throw new Error(`expected tasks, got ${result.kind}`);
      const perSlice = result.slices!.map((sl) => result.tasks.filter((t) => t.sliceSeq === sl.seq).length);
      console.info(`planner metric ${name}`, {
        slices: perSlice.length,
        tasksPerSlice: perSlice,
        smallSlices: perSlice.filter((n) => n <= 2).length,
      });
      return { result, perSlice };
    } finally {
      tmp.cleanup();
    }
  }

  it('onboarding PRD: at most 6 slices', async () => {
    const { result, perSlice } = await planSliced('onboarding-prd.md');
    expect(perSlice.length).toBeLessThanOrEqual(6);
    expect(result.tasks.length).toBeGreaterThan(0);
  }, 25 * 60_000);

  it('small PRD: at most 2 slices', async () => {
    const { perSlice } = await planSliced('small-prd.md');
    expect(perSlice.length).toBeLessThanOrEqual(2);
  }, 25 * 60_000);
});

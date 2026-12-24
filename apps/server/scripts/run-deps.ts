import { createDb } from '@graph-execution-cloud/db';
import { loadConfig } from '../src/config.js';
import { parseCliArgs } from '../src/lib/cli-args.js';
import { systemClock } from '../src/lib/clock.js';
import { createJobs } from '../src/worker/jobs.js';

/** The arguments after pnpm's leading `--`, parsed (`--hours -2` and `--hours=-2` both work). */
export function parse<T extends Parameters<typeof parseCliArgs>[1]>(
  options: T,
) {
  try {
    return parseCliArgs(process.argv.slice(2), options);
  } catch (err) {
    // A bad argument prints one line, not a stack trace.
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
}

/** Runs `fn` with the config and an open db (what the server opens), prints, sets the exit code. */
export async function runScript(
  fn: (ctx: {
    config: ReturnType<typeof loadConfig>;
    db: ReturnType<typeof createDb>['db'];
    clock: typeof systemClock;
    jobs: ReturnType<typeof createJobs>;
  }) => Promise<string>,
): Promise<void> {
  const config = loadConfig();
  const { db, pool } = createDb(config.DATABASE_URL);
  try {
    console.log(
      await fn({ config, db, clock: systemClock, jobs: createJobs() }),
    );
  } catch (err) {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

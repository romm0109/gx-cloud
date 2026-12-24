import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from '@graph-execution-cloud/db';
import { startEmbeddedPostgres } from '@graph-execution-cloud/testing';
import { freePort } from './ports.js';
import { realEnv } from './real/env.js';

export const TEMPLATE_DB = 'gx_e2e_template';

/**
 * One embedded Postgres for the whole run, with a migrated template database that every stack
 * copies (`GX_E2E_PG_URL`, read by `stack.ts`). Nothing starts without GX_E2E.
 */
/**
 * Whether this command runs the `real` project: `--project=real` / `--project real`, or no
 * `--project` at all (every project). The config lists every project whatever was selected, so
 * this reads the command line (global setup runs in the runner's own process).
 */
function realProjectSelected(argv: string[] = process.argv): boolean {
  const selected: string[] = [];
  argv.forEach((arg, i) => {
    if (arg === '--project' && argv[i + 1]) selected.push(argv[i + 1]!);
    else if (arg.startsWith('--project=')) selected.push(arg.slice('--project='.length));
  });
  return selected.length === 0 || selected.includes('real');
}

export default async function globalSetup(): Promise<(() => Promise<void>) | void> {
  if (!process.env.GX_E2E) return;
  // The real tier fails at once on a missing variable, before Postgres (its spec file checks it
  // too, but Playwright runs this setup before it loads the spec files).
  if (process.env.GX_E2E_REAL && realProjectSelected()) realEnv();
  const dir = mkdtempSync(join(tmpdir(), 'gx-e2e-pg-'));
  // Run as root, embedded-postgres runs initdb as a `postgres` user, which must reach the data dir.
  chmodSync(dir, 0o755);
  const port = await freePort();
  const pg = await startEmbeddedPostgres({
    dataDir: join(dir, 'data'),
    port,
    persistent: false,
  });
  await pg.createDatabase(TEMPLATE_DB);
  await migrate(pg.url(TEMPLATE_DB));
  // Workers start after global setup and inherit this.
  process.env.GX_E2E_PG_URL = `postgres://postgres:postgres@127.0.0.1:${port}`;
  return async () => {
    if (process.env.GX_E2E_KEEP === '1') {
      console.log(`GX_E2E_KEEP: Postgres left running on ${process.env.GX_E2E_PG_URL} (${dir})`);
      return;
    }
    await pg.stop();
    rmSync(dir, { recursive: true, force: true });
  };
}

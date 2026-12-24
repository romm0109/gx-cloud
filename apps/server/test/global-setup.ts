import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from '@graph-execution-cloud/db';
import {
  startEmbeddedPostgres,
  type EmbeddedPostgresHandle,
} from '@graph-execution-cloud/testing';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    /** `postgres://postgres:postgres@127.0.0.1:<port>`, without a database name. */
    pgBaseUrl: string;
  }
}

export const TEMPLATE_DB = 'gx_template';

let pg: EmbeddedPostgresHandle | undefined;
let dir: string | undefined;

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

export async function setup(project: TestProject): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), 'gx-test-pg-'));
  // Run as root, embedded-postgres runs initdb as a `postgres` user, which must reach the data dir.
  chmodSync(dir, 0o755);
  const port = await freePort();
  pg = await startEmbeddedPostgres({
    dataDir: join(dir, 'data'),
    port,
    persistent: false,
  });
  await pg.createDatabase(TEMPLATE_DB);
  await migrate(pg.url(TEMPLATE_DB));
  project.provide(
    'pgBaseUrl',
    `postgres://postgres:postgres@127.0.0.1:${port}`,
  );
}

export async function teardown(): Promise<void> {
  await pg?.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
}

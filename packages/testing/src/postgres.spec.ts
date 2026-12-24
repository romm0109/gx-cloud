import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { startEmbeddedPostgres } from './postgres.js';

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

describe('embedded Postgres', () => {
  it('starts, creates databases from a template and stops', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg-spec-'));
    // Run as root, initdb runs as a `postgres` user, which must reach the data dir.
    chmodSync(dir, 0o755);
    const pgh = await startEmbeddedPostgres({
      dataDir: join(dir, 'data'),
      port: await freePort(),
      persistent: false,
    });
    try {
      await pgh.createDatabase('tpl');
      const c1 = new pg.Client({ connectionString: pgh.url('tpl') });
      await c1.connect();
      await c1.query('create table t (x int); insert into t values (42)');
      await c1.end();
      await pgh.createDatabase('copy', 'tpl');
      expect(await pgh.databaseExists('copy')).toBe(true);
      const c2 = new pg.Client({ connectionString: pgh.url('copy') });
      await c2.connect();
      expect((await c2.query('select x from t')).rows).toEqual([{ x: 42 }]);
      await c2.end();
    } finally {
      await pgh.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

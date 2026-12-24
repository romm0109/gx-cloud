import { createTestDb } from '../../test/helpers.js';
import { createListener } from './listener.js';
import pg from 'pg';

describe('createListener', () => {
  it('delivers JSON payloads per channel and unsubscribes', async () => {
    const url = await createTestDb();
    const listener = createListener(url);
    const client = new pg.Client({ connectionString: url });
    await client.connect();
    try {
      const got: unknown[] = [];
      const other: unknown[] = [];
      const off = listener.on('runner_commands', (p) => got.push(p));
      listener.on('run_events', (p) => other.push(p));
      await listener.ready();
      await client.query(
        `select pg_notify('runner_commands', '{"runId":"r1"}')`,
      );
      await client.query(
        `select pg_notify('run_events', '{"runId":"r2","eventId":3}')`,
      );
      const end = Date.now() + 3000;
      while ((got.length < 1 || other.length < 1) && Date.now() < end)
        await new Promise((r) => setTimeout(r, 10));
      expect(got).toEqual([{ runId: 'r1' }]);
      expect(other).toEqual([{ runId: 'r2', eventId: 3 }]);

      off();
      await client.query(
        `select pg_notify('runner_commands', '{"runId":"r3"}')`,
      );
      await new Promise((r) => setTimeout(r, 200));
      expect(got).toHaveLength(1);
    } finally {
      await client.end();
      await listener.close();
    }
  });
});

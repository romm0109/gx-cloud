import type { Db, Tx } from '@graph-execution-cloud/db';
import { sql } from 'drizzle-orm';
import pg from 'pg';

/**
 * Listens on a Postgres channel with one dedicated connection (never a
 * transaction-mode pooler), reconnecting when it drops. Returns `unlisten`.
 */
export async function listen(
  pool: pg.Pool,
  channel: string,
  onPayload: (payload: unknown) => void,
  opts: { onError?: (err: unknown) => void; maxBackoffMs?: number } = {},
): Promise<() => Promise<void>> {
  let client: pg.Client | null = null;
  let stopped = false;
  let attempt = 0;
  let timer: NodeJS.Timeout | null = null;

  const connect = async (): Promise<void> => {
    const c = new pg.Client(pool.options);
    const dropped = () => {
      if (client !== c) return;
      client = null;
      c.removeAllListeners('notification');
      void c.end().catch(() => {});
      schedule();
    };
    c.on('error', (err) => {
      opts.onError?.(err);
      dropped();
    });
    c.on('end', dropped);
    c.on('notification', (msg) => {
      if (msg.channel !== channel) return;
      let payload: unknown = msg.payload;
      try {
        payload = JSON.parse(msg.payload ?? 'null');
      } catch {
        /* keep the raw string */
      }
      try {
        onPayload(payload);
      } catch (err) {
        opts.onError?.(err);
      }
    });
    await c.connect();
    await c.query(`LISTEN ${pg.escapeIdentifier(channel)}`);
    client = c;
    attempt = 0;
  };

  const schedule = () => {
    if (stopped || timer) return;
    const delay = Math.min(opts.maxBackoffMs ?? 10_000, 100 * 2 ** attempt++);
    timer = setTimeout(() => {
      timer = null;
      connect().catch((err) => {
        opts.onError?.(err);
        schedule();
      });
    }, delay);
  };

  await connect();

  return async () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    const c = client;
    client = null;
    if (c) {
      c.removeAllListeners();
      c.on('error', () => {});
      await c.end().catch(() => {});
    }
  };
}

/** `select pg_notify(channel, payload)`, inside the given transaction or db. */
export async function pgNotify(
  tx: Tx | Db,
  channel: string,
  payload: object,
): Promise<void> {
  await tx.execute(
    sql`select pg_notify(${channel}, ${JSON.stringify(payload)})`,
  );
}

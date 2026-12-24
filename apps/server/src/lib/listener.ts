import pg from 'pg';

/** The channels every API instance listens on (implementation guide §10). */
export const LISTENER_CHANNELS = [
  'run_events',
  'runner_commands',
  'sign_in_codes',
  'sign_in_code_acks',
] as const;
export type ListenerChannel = (typeof LISTENER_CHANNELS)[number];

export interface PgListener {
  /** Calls `fn` with each notification's JSON payload on `channel`. Returns an unsubscribe. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  on(channel: ListenerChannel, fn: (payload: any) => void): () => void;
  /** Resolves once the connection is up and listening (connects on first use). */
  ready(): Promise<void>;
  close(): Promise<void>;
}

/**
 * One dedicated `pg.Client` (never a pooled connection) that runs `LISTEN` on every channel in
 * `LISTENER_CHANNELS`, and reconnects with backoff when the connection drops. It connects on
 * the first `on()` or `ready()`, so processes that never listen hold no extra connection.
 */
export function createListener(
  databaseUrl: string,
  opts: { onError?: (err: unknown) => void; maxBackoffMs?: number } = {},
): PgListener {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const subscribers = new Map<string, Set<(payload: any) => void>>();
  let client: pg.Client | null = null;
  let connecting: Promise<void> | null = null;
  let started = false;
  let closed = false;
  let attempt = 0;
  let timer: NodeJS.Timeout | null = null;
  let readyWaiters: Array<() => void> = [];

  const onError = (err: unknown) => opts.onError?.(err);

  const connect = async (): Promise<void> => {
    const c = new pg.Client({ connectionString: databaseUrl });
    const dropped = () => {
      if (client !== c) return;
      client = null;
      c.removeAllListeners('notification');
      void c.end().catch(() => {});
      schedule();
    };
    c.on('error', (err) => {
      onError(err);
      dropped();
    });
    c.on('notification', (msg) => {
      let payload: unknown = msg.payload;
      try {
        payload = JSON.parse(msg.payload ?? 'null');
      } catch {
        /* keep the raw string */
      }
      for (const fn of subscribers.get(msg.channel) ?? []) {
        try {
          fn(payload);
        } catch (err) {
          onError(err);
        }
      }
    });
    try {
      await c.connect();
      for (const ch of LISTENER_CHANNELS)
        await c.query(`LISTEN ${pg.escapeIdentifier(ch)}`);
    } catch (err) {
      c.removeAllListeners();
      c.on('error', () => {});
      await c.end().catch(() => {});
      throw err;
    }
    if (closed) {
      await c.end().catch(() => {});
      return;
    }
    c.on('end', dropped);
    client = c;
    attempt = 0;
    const waiters = readyWaiters;
    readyWaiters = [];
    for (const w of waiters) w();
  };

  const schedule = () => {
    if (closed || timer) return;
    const delay = Math.min(opts.maxBackoffMs ?? 10_000, 100 * 2 ** attempt++);
    timer = setTimeout(() => {
      timer = null;
      connecting = connect()
        .catch((err) => {
          onError(err);
          schedule();
        })
        .finally(() => {
          connecting = null;
        });
    }, delay);
  };

  const start = () => {
    if (started || closed) return;
    started = true;
    connecting = connect()
      .catch((err) => {
        onError(err);
        schedule();
      })
      .finally(() => {
        connecting = null;
      });
  };

  return {
    on(channel, fn) {
      start();
      let set = subscribers.get(channel);
      if (!set) subscribers.set(channel, (set = new Set()));
      set.add(fn);
      return () => {
        set!.delete(fn);
      };
    },
    async ready() {
      start();
      if (client) return;
      if (closed) throw new Error('The listener is closed');
      await new Promise<void>((resolve) => readyWaiters.push(resolve));
    },
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await connecting?.catch(() => {});
      const c = client;
      client = null;
      subscribers.clear();
      const waiters = readyWaiters;
      readyWaiters = [];
      for (const w of waiters) w();
      if (c) {
        c.removeAllListeners();
        c.on('error', () => {});
        await c.end().catch(() => {});
      }
    },
  };
}

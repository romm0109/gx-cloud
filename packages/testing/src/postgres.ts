import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import EmbeddedPostgres from 'embedded-postgres';
import pg from 'pg';

export interface EmbeddedPostgresHandle {
  /** Connection URL for one database on this cluster. */
  url(dbName: string): string;
  /** Creates a database, optionally from a template. */
  createDatabase(name: string, template?: string): Promise<void>;
  /** Whether a database exists. */
  databaseExists(name: string): Promise<boolean>;
  stop(): Promise<void>;
}

export interface StartEmbeddedPostgresOptions {
  dataDir: string;
  port: number;
  persistent: boolean;
  /** Extra `postgres` flags. Non-persistent clusters default to fast, unsafe settings. */
  postgresFlags?: string[];
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export async function startEmbeddedPostgres(
  opts: StartEmbeddedPostgresOptions,
): Promise<EmbeddedPostgresHandle> {
  const { dataDir, port, persistent } = opts;
  const flags =
    opts.postgresFlags ??
    (persistent
      ? ['-c', 'max_connections=200']
      : [
          '-c',
          'fsync=off',
          '-c',
          'synchronous_commit=off',
          '-c',
          'full_page_writes=off',
          '-c',
          'max_connections=400',
        ]);
  const server = new EmbeddedPostgres({
    databaseDir: dataDir,
    user: 'postgres',
    password: 'postgres',
    port,
    persistent,
    postgresFlags: flags,
    // Run as root, initdb runs as a `postgres` user: it must own the data dir.
    createPostgresUser: process.getuid?.() === 0,
    onLog: () => {},
    onError: (e) => {
      if (process.env.DEBUG_PG) console.error(e);
    },
  });

  if (!existsSync(dataDir) || readdirSync(dataDir).length === 0) {
    mkdirSync(dataDir, { recursive: true });
    await server.initialise();
  }
  await server.start();

  const url = (dbName: string) =>
    `postgres://postgres:postgres@127.0.0.1:${port}/${dbName}`;

  async function withAdmin<T>(
    fn: (client: pg.Client) => Promise<T>,
  ): Promise<T> {
    const client = new pg.Client({ connectionString: url('postgres') });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  return {
    url,
    async createDatabase(name, template) {
      await withAdmin((c) =>
        c.query(
          `CREATE DATABASE ${quoteIdent(name)}${template ? ` TEMPLATE ${quoteIdent(template)}` : ''}`,
        ),
      );
    },
    async databaseExists(name) {
      return withAdmin(async (c) => {
        const r = await c.query(
          'select 1 from pg_database where datname = $1',
          [name],
        );
        return (r.rowCount ?? 0) > 0;
      });
    },
    async stop() {
      await server.stop();
    },
  };
}

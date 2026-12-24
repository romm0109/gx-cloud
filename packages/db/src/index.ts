import { fileURLToPath } from 'node:url';
import {
  drizzle,
  type NodePgDatabase,
  type NodePgQueryResultHKT,
} from 'drizzle-orm/node-postgres';
import { migrate as drizzleMigrate } from 'drizzle-orm/node-postgres/migrator';
import type { PgTransaction } from 'drizzle-orm/pg-core';
import type { ExtractTablesWithRelations } from 'drizzle-orm';
import { Logger, runMigrations } from 'graphile-worker';
import pg from 'pg';
import * as schema from './schema/index.js';

export type Schema = typeof schema;
export type Db = NodePgDatabase<Schema>;
export type Tx = PgTransaction<
  NodePgQueryResultHKT,
  Schema,
  ExtractTablesWithRelations<Schema>
>;

export function createDb(
  url: string,
  poolConfig: pg.PoolConfig = {},
): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: url, ...poolConfig });
  const db = drizzle(pool, { schema });
  return { db, pool };
}

export async function withTx<T>(
  db: Db,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return db.transaction(fn);
}

const quietLogger = new Logger(() => () => {});

export const MIGRATIONS_FOLDER = fileURLToPath(
  new URL('../migrations', import.meta.url),
);

/**
 * Runs the Drizzle migrations (from `migrationsFolder`, this package's by default), then
 * graphile-worker's own schema migrations.
 */
export async function migrate(
  url: string,
  migrationsFolder: string = MIGRATIONS_FOLDER,
): Promise<void> {
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await drizzleMigrate(drizzle(pool), {
      migrationsFolder,
    });
  } finally {
    await pool.end();
  }
  await runMigrations({ connectionString: url, logger: quietLogger });
}

export * from './schema/index.js';
export { bytea, citext } from './types.js';

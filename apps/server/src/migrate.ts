import { migrate } from '@graph-execution-cloud/db';
import { loadConfig } from './config.js';

/**
 * Applies the database migrations (Drizzle, then graphile-worker's schema) and exits.
 * Fly's release command runs it before new machines start (`MIGRATE_ON_START=false` there).
 */
async function main(): Promise<void> {
  const config = loadConfig();
  await migrate(config.DATABASE_URL);
  console.log('Migrations applied');
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error('Migrations failed:', err);
    process.exit(1);
  },
);

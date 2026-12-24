// The e2e suite's server (`apps/e2e/src/stack.ts`): like `pnpm dev`, but everything it needs comes
// from the environment the suite gives it (database, fakes, ports, folders). Never production.
import { migrate } from '@graph-execution-cloud/db';
import { loadConfig } from './config.js';
import { devSecrets } from './dev-secrets.js';
import { OffsetClock } from './lib/clock.js';
import { start, stopOnSignals } from './main.js';

/**
 * - `GX_E2E_DIR`: the stack's folder; the dev secrets live there, so a restart keeps sessions and
 *   encrypted keys.
 * - `GX_CLOCK_START` (ISO): the clock starts there (a restart carries the old clock over).
 * - `GX_MIGRATIONS_DIR`: the Drizzle migrations to apply at boot, instead of `packages/db`'s.
 */
async function main(): Promise<void> {
  const dir = process.env.GX_E2E_DIR;
  if (!dir) throw new Error('GX_E2E_DIR is required');
  const env: Record<string, string | undefined> = {
    ...process.env,
    // The dev routes (`/_gx/*`) are on in development only.
    NODE_ENV: 'development',
    MIGRATE_ON_START: 'false',
  };
  for (const [k, v] of Object.entries(devSecrets(dir))) env[k] ??= v;
  const config = loadConfig(env);
  await migrate(config.DATABASE_URL, env.GX_MIGRATIONS_DIR || undefined);

  const startAt = env.GX_CLOCK_START ? new Date(env.GX_CLOCK_START) : undefined;
  if (startAt && Number.isNaN(startAt.getTime()))
    throw new Error(`GX_CLOCK_START isn't a date: ${env.GX_CLOCK_START}`);
  const server = await start(config, { clock: new OffsetClock(startAt) });
  stopOnSignals(() => server.stop());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

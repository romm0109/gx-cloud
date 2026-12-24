// `pnpm dev`: embedded Postgres, the fake GitHub, Anthropic and OpenAI, then the server with role `all`.
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import {
  startEmbeddedPostgres,
  startFakeAnthropic,
  startFakeGitHub,
  startFakeOpenAI,
} from '@graph-execution-cloud/testing';
import {
  GITHUB_DEV_CLIENT_ID,
  GITHUB_DEV_CLIENT_SECRET,
  loadConfig,
} from './config.js';
import { devSecrets } from './dev-secrets.js';
import { OffsetClock } from './lib/clock.js';
import { start, stopOnSignals } from './main.js';
import { seedFakeGitHub } from '../test/dev-seed.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const dataDir = resolve(repoRoot, '.data');
const PG_PORT = 5433;
const DB_NAME = 'gx';

async function main(): Promise<void> {
  mkdirSync(dataDir, { recursive: true });
  // `pnpm dev` is always development, even when the shell exports NODE_ENV=production.
  // `<repo>/.env` (git-ignored) fills in what the shell doesn't set.
  const envFile = resolve(repoRoot, '.env');
  const fromFile = existsSync(envFile)
    ? parseEnv(readFileSync(envFile, 'utf8'))
    : {};
  const env: Record<string, string | undefined> = {
    ...fromFile,
    ...process.env,
    NODE_ENV: 'development',
  };
  for (const [k, v] of Object.entries(devSecrets(dataDir))) env[k] ??= v;
  env.EMAIL_OUTBOX_FILE ??= resolve(dataDir, 'outbox.jsonl');
  env.STORAGE_DIR ??= resolve(dataDir, 'storage');
  env.SANDBOX_ROOT ??= resolve(dataDir, 'sandboxes');
  // No sandbox cap in dev, unless the shell or `.env` sets one (`MAX_SANDBOXES=1 pnpm dev`).
  env.MAX_SANDBOXES ??= '0';
  // `touch .data/fake-sign-in/<runId>.done` finishes a fake Codex sign-in (TESTING.md).
  env.FAKE_SIGN_IN_DIR ??= resolve(dataDir, 'fake-sign-in');
  mkdirSync(env.FAKE_SIGN_IN_DIR, { recursive: true });

  const pg = await startEmbeddedPostgres({
    dataDir: resolve(dataDir, 'pg'),
    port: PG_PORT,
    persistent: true,
  });
  if (!(await pg.databaseExists(DB_NAME))) await pg.createDatabase(DB_NAME);
  env.DATABASE_URL ??= pg.url(DB_NAME);

  const cleanups: Array<() => Promise<void>> = [() => pg.stop()];

  if (env.GITHUB_MODE !== 'real') {
    const clientId = env.GITHUB_CLIENT_ID ?? GITHUB_DEV_CLIENT_ID;
    const clientSecret = env.GITHUB_CLIENT_SECRET ?? GITHUB_DEV_CLIENT_SECRET;
    const github = await startFakeGitHub({
      clientId,
      clientSecret,
      port: 4100,
    });
    await seedFakeGitHub(github);
    const anthropic = await startFakeAnthropic({ port: 4101 });
    cleanups.push(
      () => github.close(),
      () => anthropic.close(),
    );
    env.GITHUB_CLIENT_ID = clientId;
    env.GITHUB_CLIENT_SECRET = clientSecret;
    env.GITHUB_API_URL = github.apiUrl;
    env.GITHUB_WEB_URL = github.webUrl;
    env.ANTHROPIC_API_URL = anthropic.url;
    console.log(
      `fake GitHub on ${github.url} (user octo-dev), fake Anthropic on ${anthropic.url}`,
    );
  }

  // The fake OpenAI API (keys starting with sk-valid pass), unless a real one is set.
  if (env.OPENAI_API_URL === undefined) {
    const openai = await startFakeOpenAI({ port: 4102 });
    cleanups.push(() => openai.close());
    env.OPENAI_API_URL = openai.url;
    console.log(`fake OpenAI on ${openai.url}`);
  }
  env.FEATURE_CODEX ??= 'true';

  let server: Awaited<ReturnType<typeof start>>;
  try {
    server = await start(loadConfig(env), { clock: new OffsetClock() });
  } catch (err) {
    for (const c of cleanups.reverse()) await c().catch(() => {});
    throw err;
  }
  stopOnSignals(async () => {
    await server.stop();
    for (const c of cleanups.reverse()) await c().catch(() => {});
  });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

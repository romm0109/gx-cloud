import { randomBytes } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MIGRATIONS_FOLDER } from '@graph-execution-cloud/db';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { inject } from 'vitest';

/** `0012_codex_provider` on a database that has users and runs from before it. */

const USER_ID = '0190a000-0000-7000-8000-0000000000a1';
const RUN_ID = '0190a000-0000-7000-8000-0000000000b1';

let url: string;
let pool: pg.Pool;
let oldMigrations: string;

async function migrateWith(folder: string): Promise<void> {
  const p = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await migrate(drizzle(p), { migrationsFolder: folder });
  } finally {
    await p.end();
  }
}

beforeAll(async () => {
  const base = inject('pgBaseUrl');
  const name = `migr_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: `${base}/postgres` });
  await admin.connect();
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
  } finally {
    await admin.end();
  }
  url = `${base}/${name}`;
  pool = new pg.Pool({ connectionString: url });

  // The migrations up to 0010, as they were before this one.
  oldMigrations = mkdtempSync(join(tmpdir(), 'gx-migr-'));
  cpSync(MIGRATIONS_FOLDER, oldMigrations, { recursive: true });
  const journalPath = join(oldMigrations, 'meta/_journal.json');
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')) as {
    entries: Array<{ tag: string }>;
  };
  const at = journal.entries.findIndex((e) => e.tag === '0012_codex_provider');
  expect(at).toBeGreaterThan(0);
  journal.entries = journal.entries.slice(0, at);
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrateWith(oldMigrations);

  await pool.query(
    `insert into users (id, email, password_hash, arbiter_model)
     values ($1, 'old@example.com', 'x', 'claude-sonnet-5-5')`,
    [USER_ID],
  );
  await pool.query(
    `insert into runs (id, user_id, title, provider, access_mode, autonomy, task_approval, arbiter_model, limits)
     values ($1, $2, 'Old run', 'anthropic', 'api_key', 'balanced', false, 'claude-sonnet-5-5', '{}')`,
    [RUN_ID, USER_ID],
  );

  // Up to 0012 itself: later migrations (0019 wipes the runs) aren't part of this check.
  journal.entries = JSON.parse(readFileSync(join(MIGRATIONS_FOLDER, 'meta/_journal.json'), 'utf8')).entries.slice(
    0,
    at + 1,
  );
  writeFileSync(journalPath, JSON.stringify(journal));
  await migrateWith(oldMigrations);
});

afterAll(async () => {
  await pool?.end();
  if (oldMigrations) rmSync(oldMigrations, { recursive: true, force: true });
});

describe('migration 0012_codex_provider', () => {
  it('keeps an existing user’s arbiter model as the Claude strong model, with the default light model', async () => {
    const { rows } = await pool.query(
      `select default_provider, claude_strong_model, claude_light_model, codex_strong_model, codex_light_model
       from users where id = $1`,
      [USER_ID],
    );
    expect(rows[0]).toEqual({
      default_provider: 'claude',
      claude_strong_model: 'claude-sonnet-5-5',
      claude_light_model: 'claude-sonnet-5-5',
      codex_strong_model: 'gpt-6.2-sol',
      codex_light_model: 'gpt-6-luna',
    });
  });

  it('gives a new user the defaults', async () => {
    const { rows } = await pool.query(
      `insert into users (email, id, password_hash) values ('new@example.com', gen_random_uuid(), 'x')
       returning default_provider, claude_strong_model, claude_light_model, codex_strong_model, codex_light_model`,
    );
    expect(rows[0]).toEqual({
      default_provider: 'claude',
      claude_strong_model: 'claude-opus-5-5',
      claude_light_model: 'claude-sonnet-5-5',
      codex_strong_model: 'gpt-6.2-sol',
      codex_light_model: 'gpt-6-luna',
    });
  });

  it('moves existing runs to provider claude with a strong and a light model', async () => {
    const { rows } = await pool.query(
      `select provider, strong_model, light_model, sign_in_user_code from runs where id = $1`,
      [RUN_ID],
    );
    expect(rows[0]).toEqual({
      provider: 'claude',
      strong_model: 'claude-sonnet-5-5',
      light_model: 'claude-sonnet-5-5',
      sign_in_user_code: null,
    });
  });

  it('checks the providers', async () => {
    await expect(
      pool.query(`update runs set provider = 'anthropic' where id = $1`, [RUN_ID]),
    ).rejects.toThrow(/runs_provider_check/);
    await expect(
      pool.query(`update users set default_provider = 'openai' where id = $1`, [USER_ID]),
    ).rejects.toThrow(/users_default_provider_check/);
    const { rows } = await pool.query(
      `select column_default from information_schema.columns
       where table_name = 'runs' and column_name = 'provider'`,
    );
    expect(rows[0].column_default).toContain("'claude'");
  });
});

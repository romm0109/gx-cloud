import { readFileSync, readdirSync } from 'node:fs';
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import {
  ACTIVE_RUN_STATUSES,
  ENDED_RUN_STATUSES,
  HOLDING_RUN_STATUSES,
  LIVE_RUN_STATUSES,
  MIGRATIONS_FOLDER,
  QUESTION_KINDS,
  RUN_STATUSES,
  RUNNER_COMMAND_TYPES,
} from './index.js';
import * as schema from './schema/index.js';

describe('schema', () => {
  it('has the 38 tables', () => {
    const tables = (Object.values(schema) as unknown[]).filter(
      (v): v is PgTable => is(v, PgTable),
    );
    expect(tables.map((t) => getTableConfig(t).name).sort()).toHaveLength(38);
  });

  it('active statuses are the first nine run statuses', () => {
    expect([...ACTIVE_RUN_STATUSES]).toEqual(RUN_STATUSES.slice(0, 9));
  });

  it('waiting_for_github is held: neither active, live nor ended (run-retry PRD §7.1)', () => {
    expect(RUN_STATUSES).toContain('waiting_for_github');
    expect([...HOLDING_RUN_STATUSES]).toEqual(['waiting_for_github']);
    for (const list of [
      ACTIVE_RUN_STATUSES,
      LIVE_RUN_STATUSES,
      ENDED_RUN_STATUSES,
    ])
      expect(list as readonly string[]).not.toContain('waiting_for_github');
  });

  it('retries are gone: no retry question, command or attempts table', () => {
    expect(QUESTION_KINDS).not.toContain('retry');
    expect(RUNNER_COMMAND_TYPES).not.toContain('retry');
    expect(RUNNER_COMMAND_TYPES).not.toContain('finish_without_retry');
  });

  it('the main sandbox of a Codex subscription run gets build_slice and record_demo (R4)', () => {
    expect(RUNNER_COMMAND_TYPES).toContain('build_slice');
    expect(RUNNER_COMMAND_TYPES).toContain('record_demo');
  });

  it('the first migration creates the citext extension first', () => {
    const first = readdirSync(MIGRATIONS_FOLDER)
      .filter((f) => f.endsWith('.sql'))
      .sort()[0]!;
    const sql = readFileSync(`${MIGRATIONS_FOLDER}/${first}`, 'utf8');
    expect(sql.startsWith('create extension if not exists citext;')).toBe(true);
    expect(sql).toContain('runs_one_active_per_user');
  });
});

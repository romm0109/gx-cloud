import { sql, type SQL } from 'drizzle-orm';
import { customType, type AnyPgColumn } from 'drizzle-orm/pg-core';

/** Postgres `citext` (case-insensitive text). Needs `create extension citext`. */
export const citext = customType<{ data: string }>({
  dataType() {
    return 'citext';
  },
});

/** Postgres `bytea`, as a Node `Buffer`. */
export const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return 'bytea';
  },
  toDriver(value) {
    return value;
  },
  fromDriver(value) {
    return Buffer.isBuffer(value)
      ? value
      : Buffer.from(value as unknown as Uint8Array);
  },
});

function quote(values: readonly string[]): SQL {
  return sql.raw(values.map((v) => `'${v.replace(/'/g, "''")}'`).join(', '));
}

/** `column in ('a', 'b')`, for `CHECK` constraints on fixed lists. */
export function inList(column: AnyPgColumn, values: readonly string[]): SQL {
  return sql`${column} in (${quote(values)})`;
}

/** `column is null or column in ('a', 'b')`, for nullable fixed lists. */
export function nullOrInList(
  column: AnyPgColumn,
  values: readonly string[],
): SQL {
  return sql`${column} is null or ${column} in (${quote(values)})`;
}

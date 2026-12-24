/**
 * The Postgres error behind `err`: drizzle wraps a failed query in its own error ("Failed query:
 * …") with the driver's error as `cause`, so the code and message are looked up the cause chain.
 */
export interface PgErrorInfo {
  code: string;
  message: string;
  detail?: string;
  constraint?: string;
}

export function pgErrorOf(err: unknown): PgErrorInfo | null {
  for (let e = err, depth = 0; e && depth < 5; depth++) {
    const x = e as {
      code?: unknown;
      message?: unknown;
      detail?: unknown;
      constraint?: unknown;
      cause?: unknown;
    };
    if (typeof x.code === 'string' && /^[0-9A-Z]{5}$/.test(x.code))
      return {
        code: x.code,
        message: typeof x.message === 'string' ? x.message : '',
        ...(typeof x.detail === 'string' ? { detail: x.detail } : {}),
        ...(typeof x.constraint === 'string'
          ? { constraint: x.constraint }
          : {}),
      };
    e = x.cause;
  }
  return null;
}

/**
 * Errors that a retry of the whole transaction can get past: a serialization failure, a
 * deadlock, a lock or statement timeout, a lost connection or too many of them, a server
 * shutting down.
 */
const TRANSIENT_CODES = new Set([
  '40001',
  '40P01',
  '55P03',
  '57014',
  '53300',
  '57P01',
  '57P02',
  '57P03',
]);

export function isTransientPgError(err: unknown): boolean {
  const pg = pgErrorOf(err);
  if (!pg) return false;
  // Class 08: connection exceptions.
  return TRANSIENT_CODES.has(pg.code) || pg.code.startsWith('08');
}

/** `err`'s message, with the Postgres error behind it when there is one. */
export function describeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const pg = pgErrorOf(err);
  if (!pg || pg.message === message) return message;
  const detail = pg.detail ? ` (${pg.detail})` : '';
  return `${message} [postgres ${pg.code}: ${pg.message}${detail}]`;
}

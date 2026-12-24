import type { z } from 'zod';
import { AppError } from './errors.js';

/** Parses `value` with `schema`, or throws `400 invalid_request` with the zod issues. */
export function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AppError(
      400,
      'invalid_request',
      'Some fields are missing or invalid.',
      {
        issues: result.error.issues,
      },
    );
  }
  return result.data;
}

/**
 * Throws `400 invalid_request` when a string anywhere in `value` (parsed JSON) holds a NUL
 * character. Postgres can't store one, so without this the insert fails with a 500. Refused
 * instead of removed: a name, a password or a secret must not change silently.
 */
export function refuseNul(value: unknown): void {
  // A stack of our own: a deeply nested body would overflow a recursive walk.
  const stack: { value: unknown; path: string }[] = [{ value, path: '' }];
  for (let top = stack.pop(); top; top = stack.pop()) {
    const { value: v, path } = top;
    if (typeof v === 'string' && v.includes('\0'))
      throw new AppError(
        400,
        'invalid_request',
        `${path && path.length <= 100 ? path : 'The text'} contains a NUL character (\\u0000). Remove it and try again.`,
      );
    if (v === null || typeof v !== 'object' || ArrayBuffer.isView(v)) continue;
    for (const [key, item] of Object.entries(v)) {
      stack.push({ value: item, path: path ? `${path}.${key}` : key });
    }
  }
}

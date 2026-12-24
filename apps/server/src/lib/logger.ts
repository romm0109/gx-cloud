import { join } from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { pino } from 'pino';
import pinoRoll from 'pino-roll';

export const LOG_REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'headers.authorization',
  'headers.cookie',
  'headers["x-api-key"]',
  // Request bodies that may hold a key (PUT /api/v1/credentials/anthropic).
  'req.body.apiKey',
  'body.apiKey',
  'apiKey',
  '*.apiKey',
  'api_key',
  // Test secret values (PUT /api/v1/repos/:id/secrets/:name).
  'req.body.value',
  'body.value',
  '*.api_key',
  // Claude sign-in codes (MCP submit_sign_in_code, the runner's sign_in_code commands): never
  // logged. Not a bare `code`, which would hide error codes.
  'req.body.params.arguments.code',
  // POST /api/v1/runs/:runId/sign-in-code (the dashboard).
  'req.body.code',
  'body.params.arguments.code',
  'params.arguments.code',
  'arguments.code',
  'args.code',
  'payload.code',
  '*.payload.code',
  'commands[*].payload.code',
  'signInCode',
  // Run events (`run event` lines) and runner commands carry their payload as `data`.
  'data.code',
  'data.signInCode',
  'data.apiKey',
  'data.token',
  'data.email',
  'data.payload.code',
  // `run.sign_in_url` events: the device code the user types.
  'data.userCode',
  'signInUserCode',
  'email',
  'token',
  '*.token',
];

const redact = { paths: LOG_REDACT_PATHS, censor: '[redacted]' };

export interface LogFileOptions {
  /** The folder of the daily files (`server.<yyyy-MM-dd>.<n>.log`); empty: stdout only. */
  dir?: string;
  /** Files kept besides today's. */
  keepDays?: number;
}

/** A logger to stdout only. */
export function createLogger(level: string): FastifyBaseLogger {
  return pino({ level, redact }) as unknown as FastifyBaseLogger;
}

/**
 * A logger to stdout and, with `file.dir`, to a daily file there too (Docker deletes a
 * container's stdout on recreate; a mounted folder survives). Files older than `keepDays` are
 * deleted. The redact paths apply to both: pino redacts before it writes to any stream.
 */
export async function createServerLogger(
  level: string,
  file: LogFileOptions = {},
  stdout: pino.DestinationStream = process.stdout,
): Promise<FastifyBaseLogger> {
  if (!file.dir || level === 'silent') return pino({ level, redact }, stdout) as unknown as FastifyBaseLogger;
  const roll = await pinoRoll({
    file: join(file.dir, 'server'),
    frequency: 'daily',
    dateFormat: 'yyyy-MM-dd',
    extension: '.log',
    mkdir: true,
    // Files of earlier processes (before a deploy) count toward the limit too.
    limit: { count: file.keepDays ?? 14, removeOtherLogFiles: true },
  });
  return pino(
    { level, redact },
    pino.multistream([
      { level: level as pino.Level, stream: stdout },
      { level: level as pino.Level, stream: roll },
    ]),
  ) as unknown as FastifyBaseLogger;
}

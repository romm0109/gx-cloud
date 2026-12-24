import type { FastifyBaseLogger } from 'fastify';
import { Logger } from 'graphile-worker';

/**
 * Keeps a job's identity, never its payload: payloads can hold secrets such as
 * tokenized email links (`send_email`'s `data`).
 */
function withoutPayloads(
  meta: Record<string, unknown>,
): Record<string, unknown> {
  const job = meta.job as Record<string, unknown> | undefined;
  if (!job || typeof job !== 'object') return meta;
  const { id, task_identifier, attempts, max_attempts, run_at, key } = job;
  return {
    ...meta,
    job: { id, task_identifier, attempts, max_attempts, run_at, key },
  };
}

/** Routes Graphile Worker's logs to our logger. */
export function graphileLogger(logger: FastifyBaseLogger): Logger {
  return new Logger((scope) => (level, message, meta) => {
    const obj = { scope, ...withoutPayloads(meta ?? {}) };
    if (level === 'error') logger.error(obj, message);
    else if (level === 'warning') logger.warn(obj, message);
    else if (level === 'info') logger.info(obj, message);
    else logger.debug(obj, message);
  });
}

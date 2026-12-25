import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { gitHostText, type RunStatus } from '@graph-execution-cloud/contracts';
import { ZodError } from 'zod';

export class AppError extends Error {
  constructor(
    public status: number,
    public code: string, // snake_case, stable, e.g. 'repo_not_connected'
    message: string, // says what went wrong and how to fix it
    public details?: Record<string, unknown>,
  ) {
    super(gitHostText(message));
    this.name = 'AppError';
  }
}

/** A move `RUN_TRANSITIONS` refuses. Always accompanied by one `ops_alert` line. */
export class InvalidTransition extends Error {
  constructor(
    readonly runId: string,
    readonly from: RunStatus | null,
    readonly to: RunStatus,
  ) {
    super(
      from
        ? `Run ${runId} can't move from ${from} to ${to}.`
        : `Run ${runId} doesn't exist (move to ${to}).`,
    );
    this.name = 'InvalidTransition';
  }
}

export interface ErrorBody {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

export function errorBody(
  code: string,
  message: string,
  details?: Record<string, unknown>,
): ErrorBody {
  return { error: details ? { code, message, details } : { code, message } };
}

/** The windows run from a minute to an hour, so say how long is left (`retry-after`, seconds). */
export function rateLimitedMessage(retryAfter: unknown): string {
  const minutes = Math.ceil(Number(retryAfter) / 60);
  if (!(minutes > 0)) return 'Too many attempts. Try again later.';
  return `Too many attempts. Try again in ${minutes} ${minutes === 1 ? 'minute' : 'minutes'}.`;
}
export const INTERNAL_ERROR_MESSAGE =
  'Something went wrong on our side. Try again.';

const CLIENT_ERROR_CODES: Record<number, [string, string]> = {
  400: [
    'invalid_request',
    'The request is malformed. Check the body and try again.',
  ],
  404: ['not_found', 'Nothing exists at this address.'],
  405: ['method_not_allowed', 'This method isn’t allowed here.'],
  413: ['payload_too_large', 'The request body is too large.'],
  415: ['unsupported_media_type', 'Send the request body as JSON.'],
};

export function errorHandler(
  error: unknown,
  req: FastifyRequest,
  reply: FastifyReply,
): void {
  if (error instanceof AppError) {
    void reply
      .status(error.status)
      .send(errorBody(error.code, error.message, error.details));
    return;
  }
  if (error instanceof ZodError) {
    void reply.status(400).send(
      errorBody('invalid_request', 'Some fields are missing or invalid.', {
        issues: error.issues,
      }),
    );
    return;
  }
  const fe = error as Partial<FastifyError>;
  if (fe && Array.isArray(fe.validation)) {
    void reply.status(400).send(
      errorBody('invalid_request', 'Some fields are missing or invalid.', {
        issues: fe.validation,
      }),
    );
    return;
  }
  const status = typeof fe?.statusCode === 'number' ? fe.statusCode : 500;
  if (status === 429) {
    void reply
      .status(429)
      .send(
        errorBody(
          'rate_limited',
          rateLimitedMessage(reply.getHeader('retry-after')),
        ),
      );
    return;
  }
  if (status >= 400 && status < 500) {
    const [code, message] = CLIENT_ERROR_CODES[status] ?? [
      'invalid_request',
      'The request was refused.',
    ];
    void reply.status(status).send(errorBody(code, message));
    return;
  }
  req.log.error({ err: error }, 'unhandled error');
  void reply
    .status(500)
    .send(errorBody('internal_error', INTERNAL_ERROR_MESSAGE));
}

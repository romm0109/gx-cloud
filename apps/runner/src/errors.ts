export type ErrorKind = 'ours' | 'user' | 'work';

/** A failure whose `error` event the runner already sent: `main` exits without sending another. */
export class ReportedError extends Error {
  readonly kind: ErrorKind = 'ours';
  readonly step: string;
  readonly detail?: string;
  constructor(
    message: string,
    options?: { cause?: unknown; step?: string; detail?: string },
  ) {
    super(message, options?.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'ReportedError';
    this.step = options?.step ?? 'unknown';
    this.detail = options?.detail;
  }
}

/** Our bug or infrastructure. Anything unclassified is this. */
export class OursError extends ReportedError {
  override readonly kind = 'ours' as const;
  constructor(message: string, step: string, options?: { cause?: unknown; detail?: string }) {
    super(message, { ...options, step });
    this.name = 'OursError';
  }
}

/** The user's repo doesn't install or build (R7). */
export class UserError extends ReportedError {
  override readonly kind = 'user' as const;
  constructor(message: string, step: string, options?: { cause?: unknown; detail?: string }) {
    super(message, { ...options, step });
    this.name = 'UserError';
  }
}

/** A task or slice failed on its work; never ends the run. */
export class WorkError extends ReportedError {
  override readonly kind = 'work' as const;
  constructor(message: string, step: string, options?: { cause?: unknown; detail?: string }) {
    super(message, { ...options, step });
    this.name = 'WorkError';
  }
}

const steps = new WeakMap<object, string>();

/** Remembers the step an unclassified error came from, so `classify` can name it. */
export function tagStep(err: unknown, step: string): void {
  if (typeof err === 'object' && err !== null && !steps.has(err))
    steps.set(err, step);
}

/** The `error` event for any thrown value: unclassified errors are `ours`. */
export function classify(
  err: unknown,
  step: string,
): { kind: ErrorKind; step: string; cause: string; detail?: string } {
  step = (typeof err === 'object' && err !== null && steps.get(err)) || step;
  const message = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
  if (err instanceof ReportedError)
    return {
      kind: err.kind,
      step: err.step === 'unknown' ? step : err.step,
      cause: message,
      ...(err.detail ? { detail: err.detail.slice(0, 2000) } : {}),
    };
  return { kind: 'ours', step, cause: message };
}

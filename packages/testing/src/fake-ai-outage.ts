import type { IncomingMessage, ServerResponse } from 'node:http';

/** What a fake AI provider answers while it fails (`fail`, `POST /_gx/fail`). */
export interface FakeAiFailure {
  /** The status every API call answers: 429 (out of usage), 529 (overloaded) or 503. */
  status: 429 | 529 | 503;
  /** Epoch ms until which every API call fails. */
  untilMs: number;
  /** Epoch ms when the limit resets: sent as the provider's reset headers. */
  resetAt?: number;
  /** Replaces the default error text. */
  message?: string;
}

/** `null`, `status: null` or `untilMs: 0` clears the failure. */
export type FakeAiFailInput =
  | FakeAiFailure
  | (Omit<Partial<FakeAiFailure>, 'status'> & { status: null })
  | null;

const STATUSES = new Set([429, 529, 503]);

/** The failure state of one fake provider, on its own clock (`now`, epoch ms). */
export function aiOutage(now: () => number) {
  let failure: FakeAiFailure | null = null;
  return {
    set(input: FakeAiFailInput): void {
      failure =
        input && input.status !== null && input.untilMs > 0 ? { ...input } : null;
    },
    /** The failure in force now, or null. */
    current(): FakeAiFailure | null {
      if (failure && now() >= failure.untilMs) failure = null;
      return failure;
    },
    /** `retry-after`: whole seconds from now until `resetAt` (never negative). */
    retryAfter(resetAt: number): string {
      return String(Math.max(0, Math.ceil((resetAt - now()) / 1000)));
    },
  };
}

function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(raw ? (JSON.parse(raw) as Record<string, unknown>) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', reject);
  });
}

/**
 * Dev only (no auth, the fakes only): `POST /_gx/fail` with a JSON `FakeAiFailure`. Answers
 * `204`, or `400` for a status other than 429, 529, 503 or null. True when it handled `req`.
 */
export async function handleFailRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  set: (input: FakeAiFailInput) => void,
): Promise<boolean> {
  if (req.method !== 'POST' || path !== '/_gx/fail') return false;
  const p = await readJson(req);
  const status = p.status === null || p.status === undefined ? null : Number(p.status);
  if (status !== null && !STATUSES.has(status)) {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'status must be 429, 529, 503 or null' }));
    return true;
  }
  set(
    status === null
      ? null
      : {
          status: status as FakeAiFailure['status'],
          untilMs: Number(p.untilMs) || 0,
          ...(typeof p.resetAt === 'number' ? { resetAt: p.resetAt } : {}),
          ...(typeof p.message === 'string' ? { message: p.message } : {}),
        },
  );
  res.writeHead(204);
  res.end();
  return true;
}

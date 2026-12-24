import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { aiOutage, handleFailRoute, type FakeAiFailInput } from './fake-ai-outage.js';

export interface FakeOpenAI {
  /** The API base, ending in `/v1` (like `OPENAI_API_URL`). */
  url: string;
  /** Bearer keys of the `GET /v1/models` calls, in order. */
  requests: { path: string; apiKey: string | undefined }[];
  /** Makes every answer this status (e.g. 500) until set back to `null`. */
  failWith(status: number | null): void;
  /**
   * Makes every API call answer `status` until `untilMs` (epoch ms), with an OpenAI-shaped error
   * and, with `resetAt`, the `retry-after` and `x-ratelimit-reset-requests` headers. `null`,
   * `status: null` or `untilMs: 0` clears it. Same as `POST /_gx/fail` (at the server's root, not
   * under `/v1`).
   */
  fail(input: FakeAiFailInput): void;
  close(): Promise<void>;
}

/** A key the fake accepts: anything starting with `sk-valid`, e.g. `sk-valid-dev-0000000000000000`. */
export function isValidFakeOpenAIKey(key: string | undefined): boolean {
  return typeof key === 'string' && key.startsWith('sk-valid');
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

/** A fake OpenAI API: only `GET /v1/models`, to check keys. */
export async function startFakeOpenAI(
  /** `now`: the fake's clock in epoch ms (for `fail`'s `untilMs`), `Date.now` by default. */
  opts: { port?: number; now?: () => number } = {},
): Promise<FakeOpenAI> {
  const requests: FakeOpenAI['requests'] = [];
  let failStatus: number | null = null;
  const outage = aiOutage(opts.now ?? Date.now);

  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://localhost').pathname;
    if (await handleFailRoute(req, res, path, outage.set)) return;
    const failure = outage.current();
    if (failure) {
      req.resume();
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (failure.resetAt !== undefined) {
        const retryAfter = outage.retryAfter(failure.resetAt);
        headers['retry-after'] = retryAfter;
        headers['x-ratelimit-reset-requests'] = `${retryAfter}s`;
      }
      const limited = failure.status === 429;
      res.writeHead(failure.status, headers);
      return res.end(
        JSON.stringify({
          error: {
            message:
              failure.message ??
              (limited
                ? 'You exceeded your current quota.'
                : 'The engine is currently overloaded, please try again later.'),
            type: limited ? 'requests' : 'server_error',
            code: limited ? 'rate_limit_exceeded' : null,
          },
        }),
      );
    }
    const auth = req.headers.authorization;
    const apiKey = auth?.startsWith('Bearer ')
      ? auth.slice('Bearer '.length)
      : undefined;

    if (failStatus !== null)
      return json(res, failStatus, {
        error: { message: 'The server had an error.', type: 'server_error' },
      });

    if (req.method === 'GET' && path === '/v1/models') {
      requests.push({ path, apiKey });
      if (!isValidFakeOpenAIKey(apiKey))
        return json(res, 401, {
          error: {
            message: 'Incorrect API key provided.',
            type: 'invalid_request_error',
            code: 'invalid_api_key',
          },
        });
      return json(res, 200, {
        object: 'list',
        data: [{ id: 'gpt-6.2-sol', object: 'model', owned_by: 'openai' }],
      });
    }

    json(res, 404, {
      error: { message: 'Not found', type: 'invalid_request_error' },
    });
  });

  await new Promise<void>((resolve) =>
    server.listen(opts.port ?? 0, '127.0.0.1', resolve),
  );
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    fail: outage.set,
    failWith(status) {
      failStatus = status;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

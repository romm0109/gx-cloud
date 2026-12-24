import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { aiOutage, handleFailRoute, type FakeAiFailInput } from './fake-ai-outage.js';

export interface FakeAnthropicRequest {
  path: string;
  apiKey: string | undefined;
  /** The `Authorization: Bearer` token, when the call came with one (a relayed subscription call). */
  authToken?: string | undefined;
  body: unknown;
}

export interface FakeAnthropic {
  url: string;
  requests: FakeAnthropicRequest[];
  /**
   * Makes every API call answer `status` until `untilMs` (epoch ms), with a provider-shaped error
   * and, with `resetAt`, the `anthropic-ratelimit-unified-reset` and `retry-after` headers.
   * `null`, `status: null` or `untilMs: 0` clears it. Same as `POST /_gx/fail`.
   */
  fail(input: FakeAiFailInput): void;
  close(): Promise<void>;
}

/** A key the fake accepts: anything starting with `sk-ant-valid`. */
export function isValidFakeAnthropicKey(key: string | undefined): boolean {
  return typeof key === 'string' && key.startsWith('sk-ant-valid');
}

/** The Claude subscription login the fake sign-in saves, which the login relay adds as a Bearer token. */
export const FAKE_CLAUDE_LOGIN = 'fake-claude-login';

/** A Bearer token the fake accepts: the fake sign-in's login. */
export function isValidFakeAnthropicAuthToken(token: string | undefined): boolean {
  return token === FAKE_CLAUDE_LOGIN;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function unauthorized(res: ServerResponse): void {
  json(res, 401, {
    type: 'error',
    error: { type: 'authentication_error', message: 'invalid x-api-key' },
  });
}

export async function startFakeAnthropic(
  /** `now`: the fake's clock in epoch ms (for `fail`'s `untilMs`), `Date.now` by default. */
  opts: { port?: number; now?: () => number } = {},
): Promise<FakeAnthropic> {
  const requests: FakeAnthropicRequest[] = [];
  const outage = aiOutage(opts.now ?? Date.now);

  const server = createServer(async (req, res) => {
    try {
      const path = new URL(req.url ?? '/', 'http://localhost').pathname;
      if (await handleFailRoute(req, res, path, outage.set)) return;
      const failure = outage.current();
      if (failure) {
        req.resume();
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (failure.resetAt !== undefined) {
          headers['anthropic-ratelimit-unified-reset'] = String(
            Math.ceil(failure.resetAt / 1000),
          );
          headers['retry-after'] = outage.retryAfter(failure.resetAt);
        }
        const limited = failure.status === 429;
        res.writeHead(failure.status, headers);
        return res.end(
          JSON.stringify({
            type: 'error',
            error: {
              type: limited ? 'rate_limit_error' : 'overloaded_error',
              message:
                failure.message ??
                (limited ? 'You have reached your usage limit.' : 'Overloaded'),
            },
          }),
        );
      }
      const header = req.headers['x-api-key'];
      const apiKey = Array.isArray(header) ? header[0] : header;
      const auth = req.headers.authorization;
      const authToken = auth
        ? /^Bearer\s+(\S+)\s*$/i.exec(auth)?.[1]
        : undefined;
      const valid = () =>
        isValidFakeAnthropicKey(apiKey) ||
        isValidFakeAnthropicAuthToken(authToken);

      if (req.method === 'GET' && path === '/v1/models') {
        if (!valid()) return unauthorized(res);
        return json(res, 200, {
          data: [],
          has_more: false,
          first_id: null,
          last_id: null,
        });
      }

      if (req.method === 'POST' && path === '/v1/messages') {
        const raw = await readBody(req);
        if (!valid()) return unauthorized(res);
        let body: unknown = raw;
        try {
          body = JSON.parse(raw);
        } catch {
          /* keep raw */
        }
        requests.push({
          path,
          apiKey,
          ...(authToken ? { authToken } : {}),
          body,
        });
        const model =
          (body as { model?: string } | null)?.model ?? 'claude-fake';
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        const send = (event: string, data: unknown) =>
          res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        send('message_start', {
          type: 'message_start',
          message: {
            id: 'msg_fake',
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            stop_reason: null,
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        });
        send('content_block_start', {
          type: 'content_block_start',
          index: 0,
          content_block: { type: 'text', text: '' },
        });
        send('content_block_delta', {
          type: 'content_block_delta',
          index: 0,
          delta: { type: 'text_delta', text: 'ok' },
        });
        send('content_block_stop', { type: 'content_block_stop', index: 0 });
        send('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 1 },
        });
        send('message_stop', { type: 'message_stop' });
        return res.end();
      }

      json(res, 404, {
        type: 'error',
        error: { type: 'not_found_error', message: 'Not found' },
      });
    } catch (err) {
      json(res, 500, {
        type: 'error',
        error: { type: 'api_error', message: String(err) },
      });
    }
  });

  await new Promise<void>((resolve) =>
    server.listen(opts.port ?? 0, '127.0.0.1', resolve),
  );
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    fail: outage.set,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { pipeline } from 'node:stream/promises';
import { EgressError } from './auth.js';

/** Hop-by-hop headers (RFC 9110 §7.6.1), never forwarded either way. */
export const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export function responseHeaders(
  headers: IncomingHttpHeaders,
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || HOP_BY_HOP.has(k)) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Streams `req`'s body to `target` and the upstream answer back to `res`, chunk by chunk
 * (no buffering: each upstream chunk is written as soon as it arrives). Resolves with the
 * upstream status once the response has been fully sent. Throws `502 upstream_error` when
 * upstream can't be reached before it answers.
 */
export function forward(
  req: IncomingMessage,
  res: ServerResponse,
  target: URL,
  headers: OutgoingHttpHeaders,
  /** Called once upstream answered, with its status and headers (for the caller to read, never to log). */
  onStatus?: (status: number, headers: IncomingHttpHeaders) => void,
  /** Return true to keep this upstream status from the client: the body is dropped and the caller answers. */
  intercept?: (status: number) => boolean,
  /** Sent instead of `req`'s body, which the caller already read. */
  body?: Buffer,
): Promise<number> {
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise<number>((resolve, reject) => {
    let answered = false;
    const upstream = send(target, { method: req.method, headers }, (up) => {
      answered = true;
      const status = up.statusCode ?? 502;
      onStatus?.(status, up.headers);
      if (intercept?.(status)) {
        up.resume();
        up.on('end', () => resolve(status));
        up.on('error', () => resolve(status));
        return;
      }
      res.writeHead(status, responseHeaders(up.headers));
      res.flushHeaders();
      res.socket?.setNoDelay(true);
      pipeline(up, res).then(
        () => resolve(status),
        () => {
          // The client went away or upstream broke mid-stream: nothing more to send.
          res.destroy();
          resolve(status);
        },
      );
    });
    upstream.on('error', (err) => {
      if (answered) return;
      reject(
        new EgressError(
          502,
          'upstream_error',
          `Couldn’t reach ${target.host}: ${err.message}`,
        ),
      );
    });
    // The client went away: stop the upstream request too.
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    // `pipe`, not `pipeline`: an upstream failure must not destroy the client socket before the 502.
    if (body) upstream.end(body);
    else req.pipe(upstream);
  });
}

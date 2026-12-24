import type { FastifyReply } from 'fastify';
import { onDrain } from './drain.js';

/** A server-sent events stream on a hijacked Fastify reply. */
export interface SseStream {
  /** Writes one message: `id: <id>\nevent: <event>\ndata: <json>\n\n`. */
  send(event: string, data: unknown, id?: string | number): void;
  /** Writes a comment line (`: <text>`), e.g. a heartbeat. */
  comment(text: string): void;
  /** Ends the response. */
  close(): void;
  /** Calls `fn` once when the connection closes (client disconnect or `close()`). */
  onClose(fn: () => void): void;
  readonly closed: boolean;
}

/**
 * Takes over the reply and opens an SSE stream. Headers already set on the reply (e.g. a
 * re-issued session cookie) are kept, since a hijacked reply skips Fastify's own sending.
 */
export function openSse(reply: FastifyReply): SseStream {
  reply.hijack();
  const res = reply.raw;
  const headers: Record<string, string | number | string[]> = {};
  for (const [k, v] of Object.entries(reply.getHeaders()))
    if (v !== undefined) headers[k] = v as string | number | string[];
  res.writeHead(200, {
    ...headers,
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  });
  res.flushHeaders();
  // Each message is small; send it right away instead of waiting for more.
  res.socket?.setNoDelay(true);

  let closed = false;
  const handlers: Array<() => void> = [];
  let unregisterDrain = () => {};
  const finish = () => {
    if (closed) return;
    closed = true;
    unregisterDrain();
    for (const fn of handlers.splice(0)) {
      try {
        fn();
      } catch {
        /* a close handler must not break the others */
      }
    }
  };
  res.on('close', finish);
  res.on('error', finish);

  const write = (chunk: string) => {
    if (closed || res.writableEnded) return;
    res.write(chunk);
  };

  // On shutdown the response just ends, with no `end` event (that means "the run ended"), so
  // the dashboard's EventSource reconnects to the next server.
  const drain = () => {
    if (!res.writableEnded) res.end();
    finish();
  };

  const stream: SseStream = {
    send(event, data, id) {
      let msg = '';
      if (id !== undefined) msg += `id: ${id}\n`;
      msg += `event: ${event}\n`;
      msg += `data: ${JSON.stringify(data)}\n\n`;
      write(msg);
    },
    comment(text) {
      write(`: ${text.replace(/\n/g, ' ')}\n\n`);
    },
    close: drain,
    onClose(fn) {
      if (closed) fn();
      else handlers.push(fn);
    },
    get closed() {
      return closed;
    },
  };
  if (!closed) unregisterDrain = onDrain(drain);
  return stream;
}

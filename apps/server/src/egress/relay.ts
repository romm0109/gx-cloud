import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http';
import type { FastifyBaseLogger } from 'fastify';
import type { WebSocket } from 'ws';
import type { Config } from '../config.js';
import { HOP_BY_HOP } from './forward.js';

/**
 * The login relay (R6). The main sandbox of a Claude subscription run holds the Claude login; it
 * opens one WebSocket tunnel per run to the gateway (`GET /relay/v1/tunnel`). A slice or demo
 * sandbox's `/anthropic/*` call is sent down that tunnel as one framed request, and the main
 * sandbox streams Anthropic's answer back. The gateway never sees the login: the main sandbox
 * adds it. Frames are JSON text messages; they are never logged.
 */

export type RelayFrame =
  | {
      id: string;
      type: 'request';
      method: string;
      path: string;
      headers: Record<string, string | string[]>;
      bodyB64: string;
    }
  | {
      id: string;
      type: 'response_head';
      status: number;
      headers: Record<string, string | string[]>;
    }
  | { id: string; type: 'chunk'; dataB64: string }
  | { id: string; type: 'end' }
  | { id: string; type: 'error'; message: string }
  | { id: string; type: 'probe' }
  | { id: string; type: 'probe_ok' };

export type RelayAnswer =
  | { type: 'head'; status: number; headers: OutgoingHttpHeaders }
  | { type: 'chunk'; data: Buffer }
  | { type: 'end' };

export interface RelayRequest {
  method: string;
  path: string;
  headers: IncomingHttpHeaders;
  body: Buffer;
}

/** Never sent down the tunnel: the sandbox's placeholder token, cookies and hop-by-hop headers. */
const STRIP = new Set([
  ...HOP_BY_HOP,
  'authorization',
  'x-api-key',
  'cookie',
  'host',
  'content-length',
]);

/** The request headers sent down the tunnel. */
export function relayHeaders(
  headers: IncomingHttpHeaders,
): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined || STRIP.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

/** The answer headers passed back to the slice sandbox. */
function answerHeaders(
  headers: Record<string, string | string[]> | undefined,
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(headers ?? {})) {
    const key = k.toLowerCase();
    if (HOP_BY_HOP.has(key) || key === 'content-length') continue;
    out[key] = v;
  }
  return out;
}

/** An unbounded queue read with `for await`, ended or failed by the tunnel. */
class AnswerQueue implements AsyncIterable<RelayAnswer> {
  private items: RelayAnswer[] = [];
  private waiter: ((r: IteratorResult<RelayAnswer>) => void) | null = null;
  private failWaiter: ((err: unknown) => void) | null = null;
  private done = false;
  private failure: Error | null = null;

  push(item: RelayAnswer): void {
    if (this.done) return;
    if (item.type === 'end') this.done = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = this.failWaiter = null;
      w({ value: item, done: false });
    } else this.items.push(item);
  }

  fail(err: Error): void {
    if (this.done) return;
    this.done = true;
    this.failure = err;
    if (this.failWaiter) {
      const f = this.failWaiter;
      this.waiter = this.failWaiter = null;
      f(err);
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<RelayAnswer> {
    let finished = false;
    return {
      next: () => {
        if (finished) return Promise.resolve({ value: undefined, done: true });
        const item = this.items.shift();
        if (item) {
          if (item.type === 'end') finished = true;
          return Promise.resolve({ value: item, done: false });
        }
        if (this.failure) return Promise.reject(this.failure);
        if (this.done) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve, reject) => {
          this.waiter = (r) => {
            if (!r.done && r.value.type === 'end') finished = true;
            resolve(r);
          };
          this.failWaiter = reject;
        });
      },
    };
  }
}

interface Tunnel {
  sandboxId: string;
  ws: WebSocket;
  requests: Map<string, AnswerQueue>;
  probes: Map<string, () => void>;
}

export class RelayUnavailableError extends Error {
  constructor(message = 'The run’s login relay is not connected.') {
    super(message);
    this.name = 'RelayUnavailableError';
  }
}

/** One tunnel per run, by run id. */
export class RelayHub {
  private readonly tunnels = new Map<string, Tunnel>();
  /** Called once a tunnel is attached (the slices of a recovered run resume then). */
  onAttach: ((runId: string, sandboxId: string) => void) | null = null;

  constructor(private readonly logger: FastifyBaseLogger) {}

  has(runId: string): boolean {
    return this.tunnels.has(runId);
  }

  /** The run's tunnel from now on; an older one is closed. */
  attach(runId: string, sandboxId: string, ws: WebSocket): void {
    const old = this.tunnels.get(runId);
    const tunnel: Tunnel = {
      sandboxId,
      ws,
      requests: new Map(),
      probes: new Map(),
    };
    this.tunnels.set(runId, tunnel);
    if (old) {
      this.drop(runId, old, 'replaced by a newer tunnel');
      old.ws.close(4000, 'replaced');
    }
    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let frame: RelayFrame;
      try {
        frame = JSON.parse(String(data)) as RelayFrame;
      } catch {
        return;
      }
      this.onFrame(tunnel, frame);
    });
    ws.on('close', () => {
      if (this.tunnels.get(runId) === tunnel) this.tunnels.delete(runId);
      this.drop(runId, tunnel, 'the tunnel closed');
    });
    ws.on('error', () => ws.terminate());
    this.logger.info({ runId, sandboxId }, 'relay tunnel attached');
    try {
      this.onAttach?.(runId, sandboxId);
    } catch {
      /* the hook logs its own failures */
    }
  }

  private drop(runId: string, tunnel: Tunnel, why: string): void {
    for (const q of tunnel.requests.values())
      q.fail(new RelayUnavailableError(`The login relay broke off: ${why}.`));
    tunnel.requests.clear();
    tunnel.probes.clear();
    this.logger.info({ runId, sandboxId: tunnel.sandboxId }, 'relay tunnel detached');
  }

  private onFrame(tunnel: Tunnel, frame: RelayFrame): void {
    if (!frame || typeof frame.id !== 'string') return;
    if (frame.type === 'probe_ok') {
      tunnel.probes.get(frame.id)?.();
      tunnel.probes.delete(frame.id);
      return;
    }
    const q = tunnel.requests.get(frame.id);
    if (!q) return;
    switch (frame.type) {
      case 'response_head':
        q.push({
          type: 'head',
          status: Number(frame.status) || 502,
          headers: answerHeaders(frame.headers),
        });
        return;
      case 'chunk':
        q.push({ type: 'chunk', data: Buffer.from(frame.dataB64 ?? '', 'base64') });
        return;
      case 'end':
        q.push({ type: 'end' });
        tunnel.requests.delete(frame.id);
        return;
      case 'error':
        q.fail(new Error('The login relay couldn’t reach Anthropic.'));
        tunnel.requests.delete(frame.id);
        return;
      default:
        return;
    }
  }

  /**
   * Sends one request down the run's tunnel: the answer is its head, then body chunks, then its
   * end. Throws `RelayUnavailableError` when the run has no tunnel.
   */
  request(runId: string, req: RelayRequest): AsyncIterable<RelayAnswer> {
    const tunnel = this.tunnels.get(runId);
    if (!tunnel || tunnel.ws.readyState !== tunnel.ws.OPEN)
      throw new RelayUnavailableError();
    const id = randomUUID();
    const q = new AnswerQueue();
    tunnel.requests.set(id, q);
    const frame: RelayFrame = {
      id,
      type: 'request',
      method: req.method,
      path: req.path,
      headers: relayHeaders(req.headers),
      bodyB64: req.body.toString('base64'),
    };
    tunnel.ws.send(JSON.stringify(frame), (err) => {
      if (!err) return;
      tunnel.requests.delete(id);
      q.fail(new RelayUnavailableError());
    });
    return q;
  }

  /** Forgets a request whose caller went away (its later frames are ignored). */
  cancel(runId: string, answer: AsyncIterable<RelayAnswer>): void {
    const tunnel = this.tunnels.get(runId);
    if (!tunnel) return;
    for (const [id, q] of tunnel.requests)
      if (q === answer) tunnel.requests.delete(id);
  }

  /** Whether the run's tunnel answers a probe within `timeoutMs`. */
  probe(runId: string, timeoutMs = 10_000): Promise<boolean> {
    const tunnel = this.tunnels.get(runId);
    if (!tunnel || tunnel.ws.readyState !== tunnel.ws.OPEN)
      return Promise.resolve(false);
    const id = randomUUID();
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        tunnel.probes.delete(id);
        resolve(false);
      }, timeoutMs);
      timer.unref?.();
      tunnel.probes.set(id, () => {
        clearTimeout(timer);
        resolve(true);
      });
      tunnel.ws.send(JSON.stringify({ id, type: 'probe' } satisfies RelayFrame), (err) => {
        if (!err) return;
        clearTimeout(timer);
        tunnel.probes.delete(id);
        resolve(false);
      });
    });
  }

  /** Closes every tunnel (the gateway stops). */
  closeAll(): void {
    for (const [runId, t] of this.tunnels) {
      this.drop(runId, t, 'the gateway stopped');
      t.ws.terminate();
    }
    this.tunnels.clear();
  }
}

/* ---------------- Probing from another process ---------------- */

/** The header that carries the probe's signature (`relayProbeSignature`). */
export const RELAY_PROBE_HEADER = 'x-gx-relay-probe';

/**
 * The signature of a probe of `runId` from the worker to the gateway's `GET /relay/v1/probe`:
 * an HMAC of the run id with `JWT_SECRET`, which every role of the server shares. It only says
 * whether a tunnel answers.
 */
export function relayProbeSignature(config: Pick<Config, 'JWT_SECRET'>, runId: string): string {
  return createHmac('sha256', config.JWT_SECRET).update(`relay-probe:${runId}`).digest('hex');
}

export function validRelayProbeSignature(
  config: Pick<Config, 'JWT_SECRET'>,
  runId: string,
  given: string | undefined,
): boolean {
  if (!given) return false;
  const want = Buffer.from(relayProbeSignature(config, runId));
  const got = Buffer.from(given);
  return want.length === got.length && timingSafeEqual(want, got);
}

/**
 * Probes the run's login relay. With the gateway in this process (`ROLE=all`, tests) it asks the
 * hub; otherwise it calls the gateway's `GET /relay/v1/probe` (signed). False on any failure.
 */
export async function probeRelay(
  deps: { config: Config; relay?: RelayHub },
  runId: string,
  timeoutMs = 10_000,
): Promise<boolean> {
  if (deps.config.ROLE === 'all' && deps.relay)
    return deps.relay.probe(runId, timeoutMs);
  const url = new URL('/relay/v1/probe', deps.config.EGRESS_PUBLIC_URL);
  url.searchParams.set('runId', runId);
  try {
    const res = await fetch(url, {
      headers: { [RELAY_PROBE_HEADER]: relayProbeSignature(deps.config, runId) },
      signal: AbortSignal.timeout(timeoutMs + 2_000),
    });
    const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
    return res.ok && body?.ok === true;
  } catch {
    return false;
  }
}

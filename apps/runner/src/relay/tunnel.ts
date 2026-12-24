import { readFile } from 'node:fs/promises';
import {
  request as httpRequest,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import type { Socket } from 'node:net';
import { WebSocket } from 'ws';
import type { RunnerContext } from '../context.js';
import type { RunnerEnv } from '../env.js';
import { log } from '../log.js';

/**
 * The login relay's tunnel (R6), in the main sandbox of a Claude subscription run. The main
 * sandbox holds the run's one Claude login (Claude Code's own credentials file); slice and demo
 * sandboxes call the gateway's `/anthropic/*` with a placeholder token, and the gateway sends each
 * call down this tunnel. Here the login is added, Anthropic is called, and the answer is streamed
 * back. The login is read from the file for each call and never logged, emitted or saved.
 */

/** A frame of the tunnel (JSON text messages); the gateway's side is `apps/server/src/egress/relay.ts`. */
type Frame =
  | {
      id: string;
      type: 'request';
      method: string;
      path: string;
      headers: Record<string, string | string[]>;
      bodyB64: string;
    }
  | { id: string; type: 'probe' };

/** The OAuth beta Anthropic's API wants with a Claude subscription login. */
export const OAUTH_BETA = 'oauth-2025-04-20';

const HOP_BY_HOP = new Set([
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
/** Never taken from the relayed request: the login is ours to add. */
const DROP_REQUEST = new Set([
  ...HOP_BY_HOP,
  'host',
  'authorization',
  'x-api-key',
  'cookie',
  'content-length',
]);

/** Where Claude Code keeps its login: `<home>/.claude/.credentials.json`. */
export const claudeCredentialsFile = (home: string) =>
  join(home, '.claude', '.credentials.json');

/** The agent user's home, where Claude Code signs in (`GX_AGENT_HOME`, else `/home/<GX_AGENT_USER>`, else `HOME`). */
export function agentHome(
  env: Pick<RunnerEnv, 'GX_AGENT_HOME' | 'GX_AGENT_USER'>,
): string {
  if (env.GX_AGENT_HOME) return env.GX_AGENT_HOME;
  if (env.GX_AGENT_USER) return `/home/${env.GX_AGENT_USER}`;
  return process.env.HOME || homedir();
}

/** The Claude login from Claude Code's credentials file (`claudeAiOauth.accessToken`), or null. */
export async function readClaudeLogin(file: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as {
      claudeAiOauth?: { accessToken?: unknown };
    };
    const token = parsed.claudeAiOauth?.accessToken;
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}

/** The tunnel's URL from the gateway's git URL (`http://gw/git` → `ws://gw/relay/v1/tunnel`). */
export function tunnelUrl(gitBaseUrl: string): string {
  const u = new URL(gitBaseUrl);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = `${u.pathname.replace(/\/+$/, '').replace(/\/git$/, '')}/relay/v1/tunnel`;
  u.search = '';
  return u.toString();
}

export interface RelayOptions {
  /** `ws(s)://<gateway>/relay/v1/tunnel`. */
  url: string;
  /** The run token (the tunnel's auth). */
  token: string;
  /** Anthropic's API (`relay.upstreamUrl`). */
  upstreamUrl: string;
  /** Claude Code's credentials file. */
  credentialsFile: string;
  /** `HTTPS_PROXY`: an `https:` upstream is reached through it (the sandbox's only way out). */
  proxyUrl?: string;
  /** The reconnect delay after `attempt` failures in a row (1, 2, 4 … 30 s). */
  backoffMs?: (attempt: number) => number;
  /** Called after each relayed answer ended. */
  onServed?: () => void;
  /** Called when Anthropic answered 429, 529 or 503, with the reset time its headers gave. */
  onLimit?: (e: { status: number; resetsAt?: Date }) => void;
}

export interface RelayHandle {
  /** Closes the tunnel for good. */
  stop(): void;
  /** Resolves once `stop` was called. */
  stopped: Promise<void>;
  isOpen(): boolean;
  /** Called after each relayed answer ended (the `crashSandbox` scenario hooks in). */
  onServed: (() => void) | null;
}

export const defaultBackoff = (attempt: number) =>
  Math.min(30_000, 1000 * 2 ** Math.max(0, attempt));

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/** The statuses that mean the AI provider is out of usage or overloaded: their reset headers are read. */
const LIMIT_STATUSES = new Set([429, 503, 529]);

/** `1s`, `6m0s`, `1h2m3s`, `250ms` or plain seconds, in ms; null when unreadable. */
function durationMs(value: string): number | null {
  if (/^\d+(\.\d+)?$/.test(value)) return Number(value) * 1000;
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/gy;
  let total = 0;
  let matched = 0;
  for (let m = re.exec(value); m; m = re.exec(value)) {
    const n = Number(m[1]);
    total += m[2] === 'h' ? n * 3_600_000 : m[2] === 'm' ? n * 60_000 : m[2] === 's' ? n * 1000 : n;
    matched = re.lastIndex;
  }
  return matched > 0 && matched === value.length ? total : null;
}

/**
 * When the AI provider says its limit resets, from its answer's headers, in this order:
 * `anthropic-ratelimit-unified-reset` (unix seconds), `retry-after` (seconds from `now`, or an
 * HTTP date), `x-ratelimit-reset-requests` (a duration like `6m0s`, or seconds). The server has
 * the same parser (`apps/server/src/egress/ai-reset.ts`); the runner can't import it.
 */
export function resetFromHeaders(
  headers: Record<string, string | string[] | undefined>,
  now: Date,
): Date | null {
  const get = (name: string) => {
    const v = first(headers[name])?.trim();
    return v ? v : undefined;
  };
  const valid = (ms: number) => (Number.isFinite(ms) ? new Date(ms) : null);
  const isNumber = (v: string) => /^\d+(\.\d+)?$/.test(v);
  const unified = get('anthropic-ratelimit-unified-reset');
  if (unified !== undefined) {
    if (isNumber(unified)) return valid(Number(unified) * 1000);
    const at = Date.parse(unified);
    if (!Number.isNaN(at)) return new Date(at);
  }
  const retryAfter = get('retry-after');
  if (retryAfter !== undefined) {
    if (isNumber(retryAfter)) return valid(now.getTime() + Number(retryAfter) * 1000);
    const at = Date.parse(retryAfter);
    if (!Number.isNaN(at)) return new Date(at);
  }
  const openai = get('x-ratelimit-reset-requests');
  if (openai !== undefined) {
    const ms = durationMs(openai);
    if (ms !== null) return valid(now.getTime() + ms);
  }
  return null;
}

/** Opens a CONNECT tunnel through `proxyUrl` (its userinfo is the proxy's Basic auth) to `host:port`. */
function connectThroughProxy(proxyUrl: string, host: string, port: number): Promise<Socket | TLSSocket> {
  const proxy = new URL(proxyUrl);
  const auth =
    proxy.username || proxy.password
      ? `Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}`
      : undefined;
  const send = proxy.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = send({
      host: proxy.hostname,
      port: Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80),
      method: 'CONNECT',
      path: `${host}:${port}`,
      headers: { host: `${host}:${port}`, ...(auth ? { 'proxy-authorization': auth } : {}) },
    });
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        return reject(new Error(`The proxy answered ${res.statusCode} to CONNECT`));
      }
      resolve(socket);
    });
    req.once('error', reject);
    req.end();
  });
}

/** Calls Anthropic for one relayed request and resolves with the raw (still encoded) answer. */
export async function callUpstream(
  opts: Pick<RelayOptions, 'upstreamUrl' | 'proxyUrl'>,
  frame: Pick<Extract<Frame, { type: 'request' }>, 'method' | 'path' | 'headers' | 'bodyB64'>,
  login: string,
): Promise<IncomingMessage> {
  const base = opts.upstreamUrl.replace(/\/+$/, '');
  const target = new URL(`${base}${frame.path.startsWith('/') ? '' : '/'}${frame.path}`);
  const body = Buffer.from(frame.bodyB64 ?? '', 'base64');
  const headers: OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(frame.headers ?? {})) {
    if (DROP_REQUEST.has(k.toLowerCase())) continue;
    headers[k.toLowerCase()] = v;
  }
  headers.authorization = `Bearer ${login}`;
  const beta = String(first(headers['anthropic-beta'] as string | string[] | undefined) ?? '');
  if (!beta.split(',').map((b) => b.trim()).includes(OAUTH_BETA))
    headers['anthropic-beta'] = beta ? `${beta},${OAUTH_BETA}` : OAUTH_BETA;
  if (body.length > 0 || !['GET', 'HEAD'].includes(frame.method.toUpperCase()))
    headers['content-length'] = String(body.length);
  const https = target.protocol === 'https:';
  const port = Number(target.port) || (https ? 443 : 80);
  const socket =
    https && opts.proxyUrl ? await connectThroughProxy(opts.proxyUrl, target.hostname, port) : null;
  return new Promise((resolve, reject) => {
    const send = https ? httpsRequest : httpRequest;
    const req = send(
      target,
      {
        method: frame.method,
        headers,
        ...(socket
          ? {
              createConnection: () =>
                tlsConnect({ socket, servername: target.hostname }),
            }
          : {}),
      },
      resolve,
    );
    req.once('error', reject);
    req.end(body);
  });
}

/** Opens the tunnel and keeps it open (reconnecting with backoff) until `stop`. */
export function startRelayTunnel(opts: RelayOptions): RelayHandle {
  const backoff = opts.backoffMs ?? defaultBackoff;
  let stopped = false;
  let ws: WebSocket | null = null;
  let failures = 0;
  let timer: NodeJS.Timeout | null = null;
  let resolveStopped!: () => void;
  const stoppedP = new Promise<void>((r) => (resolveStopped = r));

  const handle: RelayHandle = {
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      ws?.close(1000, 'stopped');
      ws?.terminate();
      resolveStopped();
    },
    stopped: stoppedP,
    isOpen: () => ws?.readyState === WebSocket.OPEN,
    onServed: opts.onServed ?? null,
  };

  const send = (sock: WebSocket, frame: object) => {
    if (sock.readyState === WebSocket.OPEN) sock.send(JSON.stringify(frame));
  };

  const serve = async (sock: WebSocket, frame: Extract<Frame, { type: 'request' }>) => {
    const started = Date.now();
    const login = await readClaudeLogin(opts.credentialsFile);
    if (!login) {
      log.warn('relay: no Claude login in the credentials file', { path: frame.path });
      return send(sock, { id: frame.id, type: 'error', message: 'No Claude login in this sandbox.' });
    }
    let res: IncomingMessage;
    try {
      res = await callUpstream(opts, frame, login);
    } catch (err) {
      log.warn('relay: Anthropic could not be reached', {
        path: frame.path,
        error: err instanceof Error ? err.message.replaceAll(login, '[login]') : 'unknown',
      });
      return send(sock, { id: frame.id, type: 'error', message: 'Anthropic could not be reached.' });
    }
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (v === undefined || HOP_BY_HOP.has(k)) continue;
      headers[k] = v;
    }
    const status = res.statusCode ?? 502;
    send(sock, { id: frame.id, type: 'response_head', status, headers });
    let resetsAt: Date | null = null;
    if (LIMIT_STATUSES.has(status)) {
      resetsAt = resetFromHeaders(res.headers, new Date());
      try {
        opts.onLimit?.({ status, ...(resetsAt ? { resetsAt } : {}) });
      } catch (err) {
        log.warn('relay: reporting the AI limit failed', {
          error: err instanceof Error ? err.message : 'unknown',
        });
      }
    }
    try {
      for await (const chunk of res as AsyncIterable<Buffer>)
        send(sock, { id: frame.id, type: 'chunk', dataB64: chunk.toString('base64') });
      send(sock, { id: frame.id, type: 'end' });
    } catch {
      send(sock, { id: frame.id, type: 'error', message: 'The answer broke off.' });
    }
    log.info('relay: call served', {
      method: frame.method,
      path: frame.path,
      status: res.statusCode,
      ...(resetsAt ? { resetsAt: resetsAt.toISOString() } : {}),
      ms: Date.now() - started,
    });
    handle.onServed?.();
  };

  const connect = () => {
    if (stopped) return;
    const sock = new WebSocket(opts.url, {
      headers: { authorization: `Bearer ${opts.token}` },
      maxPayload: 64 * 1024 * 1024,
    });
    ws = sock;
    let refused: number | null = null;
    sock.on('open', () => {
      failures = 0;
      log.info('relay: tunnel open');
    });
    sock.on('unexpected-response', (_req, res) => {
      refused = res.statusCode ?? null;
      res.resume();
      sock.terminate();
    });
    sock.on('message', (data, isBinary) => {
      if (isBinary) return;
      let frame: Frame;
      try {
        frame = JSON.parse(String(data)) as Frame;
      } catch {
        return;
      }
      if (frame.type === 'probe') return send(sock, { id: frame.id, type: 'probe_ok' });
      if (frame.type === 'request') void serve(sock, frame);
    });
    sock.on('error', () => {
      /* `close` follows */
    });
    sock.on('close', () => {
      if (ws === sock) ws = null;
      if (stopped) return;
      // A newer sandbox took over (410) or this one may not relay (403): nothing to retry.
      if (refused === 410 || refused === 403) {
        log.warn('relay: the gateway refused the tunnel, giving up', { status: refused });
        return;
      }
      const delay = backoff(failures++);
      log.info('relay: tunnel closed, reconnecting', { delayMs: delay });
      timer = setTimeout(connect, delay);
      timer.unref?.();
    });
  };
  connect();
  return handle;
}

/** A Claude subscription run's main sandbox: it holds the login and relays it (R6). */
export const isRelayHost = (ctx: RunnerContext): boolean =>
  ctx.config.provider === 'claude' &&
  ctx.config.accessMode === 'subscription' &&
  (ctx.config.job ?? 'main') === 'main';

/**
 * Starts the run's relay once (after the sign-in, or again after a restore that signed in). Null
 * when this sandbox isn't a relay host or the server gave no relay config.
 */
export function startRelay(ctx: RunnerContext): RelayHandle | null {
  if (!isRelayHost(ctx)) return null;
  if (ctx.relay) return ctx.relay;
  const relay = ctx.config.relay;
  if (!relay) {
    log.warn('relay: this run has no relay config');
    return null;
  }
  ctx.relay = startRelayTunnel({
    url: tunnelUrl(ctx.config.gateway.gitBaseUrl),
    token: ctx.env.GX_RUN_TOKEN,
    upstreamUrl: relay.upstreamUrl,
    credentialsFile: claudeCredentialsFile(agentHome(ctx.env)),
    ...(ctx.env.HTTPS_PROXY ? { proxyUrl: ctx.env.HTTPS_PROXY } : {}),
    onLimit: ({ status, resetsAt }) =>
      ctx.api.emit({
        type: 'ai_limit',
        status,
        ...(resetsAt ? { resetsAt: resetsAt.toISOString() } : {}),
      }),
  });
  return ctx.relay;
}

/** Stops the relay (the run ended, or the sandbox shuts down). */
export function stopRelay(ctx: RunnerContext): void {
  ctx.relay?.stop();
}

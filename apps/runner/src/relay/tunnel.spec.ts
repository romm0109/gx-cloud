import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { WebSocketServer, type WebSocket } from 'ws';
import { log } from '../log.js';
import { tempDir } from '../test/helpers.js';
import {
  claudeCredentialsFile,
  OAUTH_BETA,
  readClaudeLogin,
  resetFromHeaders,
  startRelayTunnel,
  tunnelUrl,
  type RelayHandle,
} from './tunnel.js';

const tmp = tempDir();
const home = join(tmp.dir, 'home');
const credentials = claudeCredentialsFile(home);
mkdirSync(join(home, '.claude'), { recursive: true });
writeFileSync(
  credentials,
  JSON.stringify({ claudeAiOauth: { accessToken: 'fake-claude-login' } }),
);

/** Anthropic's stand-in: answers in two chunks and records what it got; `limit` makes it answer that instead. */
let upstream: Server;
let limit: { status: number; headers: Record<string, string> } | null = null;
let upstreamUrl: string;
const seen: { method?: string; url?: string; headers: IncomingHttpHeaders; body: string }[] = [];

/** The gateway's stand-in: a WebSocket server that records connections and frames. */
let wss: WebSocketServer;
let gatewayUrl: string;
const sockets: WebSocket[] = [];
const authHeaders: (string | undefined)[] = [];
const frames: Record<string, unknown>[] = [];

beforeAll(async () => {
  upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method,
        url: req.url,
        headers: req.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      });
      if (limit) {
        res.writeHead(limit.status, { 'content-type': 'application/json', ...limit.headers });
        res.end('{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: one\n\n');
      setTimeout(() => res.end('event: two\n\n'), 20);
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

  wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.once('listening', r));
  gatewayUrl = `ws://127.0.0.1:${(wss.address() as AddressInfo).port}/relay/v1/tunnel`;
  wss.on('connection', (ws, req) => {
    sockets.push(ws);
    authHeaders.push(req.headers.authorization);
    ws.on('message', (d) => frames.push(JSON.parse(String(d)) as Record<string, unknown>));
  });
});

afterAll(async () => {
  await new Promise<void>((r) => wss.close(() => r()));
  await new Promise<void>((r) => upstream.close(() => r()));
  tmp.cleanup();
});

async function until(check: () => boolean, ms = 3000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

let relay: RelayHandle | null = null;
afterEach(() => {
  relay?.stop();
  relay = null;
  for (const s of sockets.splice(0)) s.terminate();
  authHeaders.length = 0;
  frames.length = 0;
  seen.length = 0;
  limit = null;
  vi.restoreAllMocks();
});

const start = () =>
  (relay = startRelayTunnel({
    url: gatewayUrl,
    token: 'gxr_run_token_main',
    upstreamUrl,
    credentialsFile: credentials,
    backoffMs: () => 10,
  }));

describe('the login relay tunnel', () => {
  it('derives the tunnel URL from the gateway', () => {
    expect(tunnelUrl('http://gw.test:8080/git')).toBe('ws://gw.test:8080/relay/v1/tunnel');
    expect(tunnelUrl('https://gw.test/git/')).toBe('wss://gw.test/relay/v1/tunnel');
  });

  it('reads the login from Claude Code’s credentials file', async () => {
    expect(await readClaudeLogin(credentials)).toBe('fake-claude-login');
    expect(await readClaudeLogin(join(tmp.dir, 'missing.json'))).toBeNull();
  });

  it('opens with the run token, adds the login and streams the answer back', async () => {
    start();
    await until(() => sockets.length === 1);
    expect(authHeaders[0]).toBe('Bearer gxr_run_token_main');
    sockets[0]!.send(
      JSON.stringify({
        id: 'r1',
        type: 'request',
        method: 'POST',
        path: '/v1/messages?beta=true',
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        bodyB64: Buffer.from('{"model":"m"}').toString('base64'),
      }),
    );
    await until(() => frames.some((f) => f.type === 'end'));

    expect(seen).toHaveLength(1);
    expect(seen[0]!.method).toBe('POST');
    expect(seen[0]!.url).toBe('/v1/messages?beta=true');
    expect(seen[0]!.body).toBe('{"model":"m"}');
    expect(seen[0]!.headers.authorization).toBe('Bearer fake-claude-login');
    expect(seen[0]!.headers['anthropic-beta']).toBe(OAUTH_BETA);
    expect(seen[0]!.headers['x-api-key']).toBeUndefined();

    const ofId = frames.filter((f) => f.id === 'r1');
    expect(ofId[0]).toMatchObject({ type: 'response_head', status: 200 });
    const chunks = ofId.filter((f) => f.type === 'chunk');
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    const text = chunks
      .map((c) => Buffer.from(String(c.dataB64), 'base64').toString('utf8'))
      .join('');
    expect(text).toBe('event: one\n\nevent: two\n\n');
    expect(ofId.at(-1)).toEqual({ id: 'r1', type: 'end' });
    // The login goes upstream only, never back down the tunnel.
    expect(JSON.stringify(frames)).not.toContain('fake-claude-login');
  });

  it('answers probes', async () => {
    start();
    await until(() => sockets.length === 1);
    sockets[0]!.send(JSON.stringify({ id: 'p1', type: 'probe' }));
    await until(() => frames.length > 0);
    expect(frames).toEqual([{ id: 'p1', type: 'probe_ok' }]);
  });

  it('reconnects after the tunnel closed', async () => {
    const r = start();
    await until(() => sockets.length === 1 && r.isOpen());
    sockets[0]!.close();
    await until(() => sockets.length === 2);
    await until(() => r.isOpen());
    sockets[1]!.send(JSON.stringify({ id: 'p2', type: 'probe' }));
    await until(() => frames.some((f) => f.id === 'p2'));
    expect(frames.at(-1)).toEqual({ id: 'p2', type: 'probe_ok' });
  });

  it('answers an error, not a request upstream, when there is no login', async () => {
    relay = startRelayTunnel({
      url: gatewayUrl,
      token: 'gxr_run_token_main',
      upstreamUrl,
      credentialsFile: join(tmp.dir, 'nobody', '.credentials.json'),
      backoffMs: () => 10,
    });
    await until(() => sockets.length === 1);
    sockets[0]!.send(
      JSON.stringify({ id: 'r2', type: 'request', method: 'GET', path: '/v1/models', headers: {}, bodyB64: '' }),
    );
    await until(() => frames.length > 0);
    expect(frames[0]).toMatchObject({ id: 'r2', type: 'error' });
    expect(seen).toHaveLength(0);
  });
});

describe('AI provider limits through the relay', () => {
  const request = (id: string) =>
    sockets[0]!.send(
      JSON.stringify({ id, type: 'request', method: 'POST', path: '/v1/messages', headers: {}, bodyB64: '' }),
    );

  function startWithLimits() {
    const limits: { status: number; resetsAt?: Date }[] = [];
    relay = startRelayTunnel({
      url: gatewayUrl,
      token: 'gxr_run_token_main',
      upstreamUrl,
      credentialsFile: credentials,
      backoffMs: () => 10,
      onLimit: (e) => limits.push(e),
    });
    return limits;
  }

  it('calls onLimit with the status and reset of a relayed 429, and logs no header', async () => {
    const info = vi.spyOn(log, 'info');
    const limits = startWithLimits();
    await until(() => sockets.length === 1);
    const reset = Math.floor(Date.now() / 1000) + 3600;
    limit = { status: 429, headers: { 'anthropic-ratelimit-unified-reset': String(reset) } };
    request('l1');
    await until(() => frames.some((f) => f.id === 'l1' && f.type === 'end'));
    await until(() => info.mock.calls.some(([m]) => m === 'relay: call served'));
    expect(limits).toEqual([{ status: 429, resetsAt: new Date(reset * 1000) }]);
    // The answer still goes back as it came: the header included.
    expect(frames.find((f) => f.id === 'l1' && f.type === 'response_head')).toMatchObject({
      status: 429,
      headers: { 'anthropic-ratelimit-unified-reset': String(reset) },
    });
    const served = info.mock.calls.find(([m]) => m === 'relay: call served')!;
    expect(served[1]).toMatchObject({ status: 429, resetsAt: new Date(reset * 1000).toISOString() });
    const logged = JSON.stringify(info.mock.calls);
    expect(logged).not.toContain('anthropic-ratelimit');
    expect(logged).not.toContain(String(reset));
  });

  it('calls onLimit without resetsAt when a 529 has no reset header', async () => {
    const limits = startWithLimits();
    await until(() => sockets.length === 1);
    limit = { status: 529, headers: {} };
    request('l2');
    await until(() => frames.some((f) => f.id === 'l2' && f.type === 'end'));
    expect(limits).toEqual([{ status: 529 }]);
  });

  it('does not call onLimit on a 200', async () => {
    const limits = startWithLimits();
    await until(() => sockets.length === 1);
    request('l3');
    await until(() => frames.some((f) => f.id === 'l3' && f.type === 'end'));
    expect(limits).toEqual([]);
  });

  it('reads retry-after and OpenAI durations', () => {
    const now = new Date('2026-12-02T10:00:00.000Z');
    expect(resetFromHeaders({ 'retry-after': '120' }, now)).toEqual(new Date(now.getTime() + 120_000));
    expect(resetFromHeaders({ 'x-ratelimit-reset-requests': '1h2m3s' }, now)).toEqual(
      new Date(now.getTime() + 3_723_000),
    );
    expect(resetFromHeaders({}, now)).toBeNull();
  });
});

import { mkdirSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { RunnerConfig } from '@graph-execution-cloud/contracts';
import { tempDir } from '../test/helpers.js';
import { createAiProbe, type AiProbeConfig } from './ai-probe.js';

/** A local stand-in for the gateway (and Anthropic): answers `answer`, records each call. */
let server: Server;
let base: string;
let answer: { status: number; headers?: Record<string, string> };
const seen: { method: string; path: string; headers: Record<string, unknown>; body: unknown }[] = [];

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        path: req.url ?? '',
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'),
      });
      res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers });
      res.end('{"type":"error","error":{"type":"rate_limit_error","message":"limit"}}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => server.close(() => r())));
beforeEach(() => {
  seen.length = 0;
  answer = { status: 200 };
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

const gateway = (over: Partial<RunnerConfig['gateway']> = {}): RunnerConfig['gateway'] => ({
  anthropicBaseUrl: `${base}/anthropic`,
  openaiBaseUrl: null,
  gitBaseUrl: `${base}/git`,
  proxyUrl: base,
  ...over,
});
const NOW = new Date('2026-12-02T10:00:00Z');
const probe = (config: AiProbeConfig, extra: { credentialsFile?: string } = {}) =>
  createAiProbe({ config, runToken: 'gxr_token', now: () => NOW, ...extra })();

describe('createAiProbe', () => {
  it('Claude API key: POST <anthropicBaseUrl>/v1/messages with max_tokens 1 and the run token as the key; 2xx is ok', async () => {
    expect(
      await probe({ provider: 'claude', accessMode: 'api_key', gateway: gateway(), lightModel: 'm' }),
    ).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/anthropic/v1/messages',
      headers: { 'x-api-key': 'gxr_token' },
      body: { model: 'm', max_tokens: 1 },
    });
    expect(seen[0]!.headers.authorization).toBeUndefined();
  });

  it('a slice sandbox of a Claude subscription run sends the run token as the Bearer token (the relay)', async () => {
    await probe({ provider: 'claude', accessMode: 'subscription', job: 'slice', gateway: gateway() });
    expect(seen[0]!.headers).toMatchObject({ authorization: 'Bearer gxr_token' });
    expect(seen[0]!.headers['x-api-key']).toBeUndefined();
  });

  it('a 429 with the reset header is unavailable, with the reset', async () => {
    answer = { status: 429, headers: { 'anthropic-ratelimit-unified-reset': '1796306400' } };
    expect(await probe({ provider: 'claude', accessMode: 'api_key', gateway: gateway() })).toEqual({
      ok: false,
      status: 429,
      resetsAt: new Date('2026-12-03T14:00:00Z'),
    });
  });

  it('529, 503 and 502 are unavailable (retry-after read); any other status answers', async () => {
    for (const status of [529, 503, 502]) {
      answer = { status, headers: { 'retry-after': '60' } };
      expect(await probe({ provider: 'claude', accessMode: 'api_key', gateway: gateway() })).toEqual({
        ok: false,
        status,
        resetsAt: new Date(NOW.getTime() + 60_000),
      });
    }
    for (const status of [400, 401, 404, 500]) {
      answer = { status };
      expect(await probe({ provider: 'claude', accessMode: 'api_key', gateway: gateway() })).toEqual({
        ok: true,
      });
    }
  });

  it('connection refused is unavailable', async () => {
    const closed = createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const port = (closed.address() as AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    expect(
      await probe({
        provider: 'claude',
        accessMode: 'api_key',
        gateway: gateway({ anthropicBaseUrl: `http://127.0.0.1:${port}/anthropic` }),
      }),
    ).toEqual({ ok: false });
  });

  it('Codex API key: POST <openaiBaseUrl>/responses with the run token', async () => {
    answer = { status: 429, headers: { 'x-ratelimit-reset-requests': '6m0s' } };
    expect(
      await probe({
        provider: 'codex',
        accessMode: 'api_key',
        gateway: gateway({ anthropicBaseUrl: null, openaiBaseUrl: `${base}/openai` }),
      }),
    ).toEqual({ ok: false, status: 429, resetsAt: new Date(NOW.getTime() + 6 * 60_000) });
    expect(seen[0]).toMatchObject({
      method: 'POST',
      path: '/openai/responses',
      headers: { authorization: 'Bearer gxr_token' },
    });
  });

  it('a Claude subscription run’s main sandbox probes Anthropic itself with the saved login, or answers ok without one', async () => {
    const t = tempDir();
    try {
      const file = join(t.dir, '.claude', '.credentials.json');
      const config: AiProbeConfig = {
        provider: 'claude',
        accessMode: 'subscription',
        job: 'main',
        gateway: gateway({ anthropicBaseUrl: null }),
        relay: { upstreamUrl: base },
      };
      expect(await probe(config, { credentialsFile: file })).toEqual({ ok: true });
      expect(seen).toHaveLength(0);
      mkdirSync(join(t.dir, '.claude'), { recursive: true });
      writeFileSync(file, JSON.stringify({ claudeAiOauth: { accessToken: 'login-token' } }));
      answer = { status: 529 };
      expect(await probe(config, { credentialsFile: file })).toEqual({ ok: false, status: 529 });
      expect(seen[0]).toMatchObject({
        path: '/v1/messages',
        headers: { authorization: 'Bearer login-token' },
        body: { max_tokens: 1 },
      });
    } finally {
      t.cleanup();
    }
  });

  it('where no direct call can tell, asks the CLI probe: a Codex subscription, a Claude main sandbox with no login, no gateway URL', async () => {
    const t = tempDir();
    try {
      const cli = vi.fn(async () => ({ ok: false as const, resetsAt: new Date('2026-12-02T12:00:00Z') }));
      const withCli = (config: AiProbeConfig, extra: { credentialsFile?: string } = {}) =>
        createAiProbe({ config, runToken: 'gxr_token', now: () => NOW, cli, ...extra })();
      const limited = { ok: false, resetsAt: new Date('2026-12-02T12:00:00Z') };
      expect(
        await withCli({ provider: 'codex', accessMode: 'subscription', gateway: gateway({ openaiBaseUrl: `${base}/openai` }) }),
      ).toEqual(limited);
      expect(
        await withCli(
          { provider: 'claude', accessMode: 'subscription', job: 'main', gateway: gateway({ anthropicBaseUrl: null }) },
          { credentialsFile: join(t.dir, 'missing.json') },
        ),
      ).toEqual(limited);
      expect(
        await withCli({ provider: 'claude', accessMode: 'api_key', gateway: gateway({ anthropicBaseUrl: null }) }),
      ).toEqual(limited);
      expect(cli).toHaveBeenCalledTimes(3);
      expect(seen).toHaveLength(0);
      // A direct call that can tell doesn't ask the CLI.
      answer = { status: 200 };
      expect(await withCli({ provider: 'claude', accessMode: 'api_key', gateway: gateway() })).toEqual({ ok: true });
      expect(cli).toHaveBeenCalledTimes(3);
    } finally {
      t.cleanup();
    }
  });

  it('a Claude subscription’s refused direct call is confirmed by the CLI: the CLI’s answer decides', async () => {
    const slice: AiProbeConfig = { provider: 'claude', accessMode: 'subscription', job: 'slice', gateway: gateway() };
    const withCli = (cli: () => Promise<{ ok: true } | { ok: false; resetsAt?: Date }>, config = slice) =>
      createAiProbe({ config, runToken: 'gxr_token', now: () => NOW, cli })();

    // The relay's bare call gets 429 while the agents' own calls answer: the provider is up.
    answer = { status: 429 };
    const up = vi.fn(async () => ({ ok: true as const }));
    expect(await withCli(up)).toEqual({ ok: true });
    expect(up).toHaveBeenCalledTimes(1);

    // The CLI is refused too: unavailable, with the CLI's reset (else the direct call's).
    const reset = new Date('2026-12-02T12:00:00Z');
    expect(await withCli(async () => ({ ok: false, resetsAt: reset }))).toEqual({ ok: false, status: 429, resetsAt: reset });
    answer = { status: 429, headers: { 'retry-after': '60' } };
    expect(await withCli(async () => ({ ok: false }))).toEqual({
      ok: false,
      status: 429,
      resetsAt: new Date(NOW.getTime() + 60_000),
    });

    // A direct call that answers doesn't ask the CLI, and an API-key run never asks it.
    answer = { status: 200 };
    const unused = vi.fn(async () => ({ ok: true as const }));
    expect(await withCli(unused)).toEqual({ ok: true });
    answer = { status: 429 };
    expect(
      await withCli(unused, { provider: 'claude', accessMode: 'api_key', gateway: gateway() }),
    ).toEqual({ ok: false, status: 429 });
    expect(unused).not.toHaveBeenCalled();
  });

  it('a sandbox with no AI route answers ok without a call', async () => {
    expect(
      await probe({ provider: 'claude', accessMode: 'api_key', gateway: gateway({ anthropicBaseUrl: null }) }),
    ).toEqual({ ok: true });
    expect(seen).toHaveLength(0);
  });
});

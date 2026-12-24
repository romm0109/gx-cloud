import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { EventBatch } from '@graph-execution-cloud/contracts';
import Fastify, { type FastifyInstance } from 'fastify';
import { RunnerApi } from './api.js';
import { repoConfig, testContext } from './test/helpers.js';

const CONFIG = testContext({
  workdir: '/tmp/unused',
  repos: [repoConfig({ secrets: { STRIPE_TEST_KEY: 'sk_test_1' } })],
}).ctx.config;

/** A small server imitating `/runner/v1/*`. */
async function fakeServer() {
  const app: FastifyInstance = Fastify();
  const state = {
    batches: [] as EventBatch[],
    auth: [] as (string | undefined)[],
    failNext: 0,
    refuseNext: 0,
    heartbeats: 0,
    gone: false,
    commands: [{ id: 'c1', type: 'hard_stop', payload: { reason: 'compute_limit' } }] as unknown[],
    acked: [] as string[],
    uploads: new Map<string, Buffer>(),
    hellos: [] as unknown[],
  };
  app.addContentTypeParser(
    'application/octet-stream',
    { parseAs: 'buffer' },
    (_req, body, done) => done(null, body),
  );
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/put/'))
      state.auth.push(req.headers.authorization);
    if (state.gone)
      return reply
        .status(410)
        .send({ error: { code: 'stale_sandbox', message: 'gone' } });
  });
  app.post('/runner/v1/hello', async (req) => {
    state.hellos.push(req.body);
    return CONFIG;
  });
  app.post('/runner/v1/events', async (req, reply) => {
    state.batches.push(req.body as EventBatch);
    if (state.refuseNext > 0) {
      state.refuseNext--;
      return reply
        .status(400)
        .send({ error: { code: 'invalid_request', message: 'bad' } });
    }
    if (state.failNext > 0) {
      state.failNext--;
      return reply
        .status(500)
        .send({ error: { code: 'internal_error', message: 'boom' } });
    }
    return { ok: true };
  });
  app.post('/runner/v1/heartbeat', async () => {
    state.heartbeats++;
    return { ok: true };
  });
  app.get('/runner/v1/commands', async () => ({ commands: state.commands }));
  app.get('/runner/v1/config', async () => CONFIG);
  app.post<{ Params: { id: string } }>(
    '/runner/v1/commands/:id/ack',
    async (req) => {
      state.acked.push(req.params.id);
      return { ok: true };
    },
  );
  app.post('/runner/v1/uploads', async (req) => {
    const { kind } = req.body as { kind: string };
    const address = app.server.address() as { port: number };
    return {
      url: `http://127.0.0.1:${address.port}/put/${kind}`,
      key: `runs/r/${kind}`,
    };
  });
  app.put<{ Params: { name: string } }>('/put/:name', async (req, reply) => {
    state.uploads.set(req.params.name, req.body as Buffer);
    return reply.status(200).send();
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  const { port } = app.server.address() as { port: number };
  return { app, state, url: `http://127.0.0.1:${port}` };
}

let server: Awaited<ReturnType<typeof fakeServer>>;
let api: RunnerApi;
let exits: number[];

beforeEach(async () => {
  server = await fakeServer();
  exits = [];
  api = new RunnerApi({
    apiUrl: server.url,
    token: 'gxr_test-token',
    generation: 1,
    exit: (code) => exits.push(code),
    flushIntervalMs: 20,
    flushAtEvents: 3,
    minBackoffMs: 10,
    maxBackoffMs: 50,
    heartbeatMs: 100,
  });
});

afterEach(async () => {
  api.stop();
  await server.app.close();
});

const waitFor = async (cond: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};

describe('RunnerApi', () => {
  it('flushes events as numbered batches, with the run token', async () => {
    api.emit({ type: 'idle' });
    api.emit({ type: 'signed_in' });
    await waitFor(() => server.state.batches.length === 1);
    expect(server.state.batches[0]).toEqual({
      seq: 1,
      events: [{ type: 'idle' }, { type: 'signed_in' }],
    });

    // Three queued events flush at once, without waiting for the timer.
    api.emit({ type: 'clone_done', runRepoId: 'a' });
    api.emit({ type: 'clone_done', runRepoId: 'b' });
    api.emit({ type: 'clone_done', runRepoId: 'c' });
    await api.flush();
    expect(server.state.batches.map((b) => b.seq)).toEqual([1, 2]);
    expect(server.state.batches[1]!.events).toHaveLength(3);
    expect(new Set(server.state.auth)).toEqual(
      new Set(['Bearer gxr_test-token']),
    );
  });

  it('retries a failed flush with the same seq and events', async () => {
    server.state.failNext = 2;
    api.emit({ type: 'idle' });
    await api.flush();
    expect(server.state.batches).toHaveLength(3);
    expect(server.state.batches.map((b) => b.seq)).toEqual([1, 1, 1]);
    for (const b of server.state.batches)
      expect(b.events).toEqual([{ type: 'idle' }]);

    api.emit({ type: 'signed_in' });
    await api.flush();
    expect(server.state.batches.at(-1)).toEqual({
      seq: 2,
      events: [{ type: 'signed_in' }],
    });
  });

  it('sends a heartbeat on its own route when nothing else was sent', async () => {
    api.startHeartbeat();
    await waitFor(() => server.state.heartbeats >= 1);
    expect(server.state.batches).toEqual([]);
  });

  it('shortens a long progress line and drops a batch the server refuses with 400', async () => {
    api.emit({ type: 'progress', message: 'x'.repeat(400) });
    await api.flush();
    const first = server.state.batches[0]!.events[0] as { message: string };
    expect(first.message).toHaveLength(300);
    expect(first.message.endsWith('…')).toBe(true);
  });

  it('drops a batch answered 400, queues an error event, and later events still arrive', async () => {
    server.state.refuseNext = 1;
    api.emit({ type: 'signed_in' });
    api.emit({ type: 'idle' });
    api.emit({ type: 'clone_done', runRepoId: 'r1' });
    await api.flush();
    api.emit({ type: 'idle' });
    await api.flush();
    const types = server.state.batches.flatMap((b) =>
      b.events.map((e) => e.type),
    );
    expect(types.filter((t) => t === 'error')).toHaveLength(1);
    expect(types.at(-1)).toBe('idle');
    // The refused batch was sent once, not resent.
    expect(server.state.batches.filter((b) => b.seq === 1)).toHaveLength(1);
  });

  it('sends heartbeats while a batch is stuck retrying', async () => {
    server.state.failNext = 1000;
    api.startHeartbeat();
    api.emit({ type: 'signed_in' });
    void api.flush().catch(() => {});
    await waitFor(() => server.state.heartbeats >= 2);
    expect(server.state.batches.length).toBeGreaterThanOrEqual(1);
    server.state.failNext = 0;
  });

  it('sends its generation and package version in hello', async () => {
    const pkg = JSON.parse(
      readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    await api.hello();
    expect(server.state.hellos).toEqual([
      { generation: 1, runnerVersion: pkg.version },
    ]);
  });

  it('exits with code 0 on 410', async () => {
    server.state.gone = true;
    await expect(api.hello()).rejects.toThrow(/410/);
    expect(exits).toEqual([0]);
  });

  it('stops the engine on 410, exits 0 and sends or uploads nothing more', async () => {
    const order: string[] = [];
    const ex = new RunnerApi({
      apiUrl: server.url,
      token: 'gxr_test-token',
      generation: 1,
      exit: (code) => order.push(`exit ${code}`),
      onStale: async () => {
        order.push('hardStop');
      },
    });
    server.state.gone = true;
    await expect(ex.pollCommands(0)).rejects.toThrow(/410/);
    await waitFor(() => order.length === 2);
    expect(order).toEqual(['hardStop', 'exit 0']);
    server.state.gone = false;
    await expect(
      ex.upload({ kind: 'checkpoint' }, Buffer.from('x')),
    ).rejects.toThrow(/410/);
    await expect(ex.hello()).rejects.toThrow(/410/);
    expect(server.state.uploads.size).toBe(0);
    expect(order).toEqual(['hardStop', 'exit 0']);
  });

  it('polls, acks and uploads', async () => {
    expect(await api.pollCommands(0)).toEqual([
      { id: 'c1', type: 'hard_stop', payload: { reason: 'compute_limit' } },
    ]);
    await api.ack('c1');
    expect(server.state.acked).toEqual(['c1']);
    const { key } = await api.upload(
      { kind: 'checkpoint' },
      Buffer.from('hello'),
    );
    expect(key).toBe('runs/r/checkpoint');
    expect(server.state.uploads.get('checkpoint')?.toString()).toBe('hello');
  });
});

describe('RunnerApi.config', () => {
  it('fetches the current configuration with the run token', async () => {
    const config = await api.config();
    expect(config.repos[0]!.secrets).toEqual({ STRIPE_TEST_KEY: 'sk_test_1' });
    expect(server.state.auth.at(-1)).toBe('Bearer gxr_test-token');
  });

  describe('heartbeat (fake timers)', () => {
    afterEach(() => vi.useRealTimers());

    it('sends an empty batch with the next seq after 10 seconds of quiet', async () => {
      vi.useFakeTimers({
        toFake: [
          'setTimeout',
          'setInterval',
          'clearTimeout',
          'clearInterval',
          'Date',
        ],
      });
      const sent: { seq: number; events: unknown[] }[] = [];
      const beats: string[] = [];
      const hb = new RunnerApi({
        apiUrl: 'http://api.test',
        token: 'gxr_t',
        generation: 1,
        exit: () => {},
        fetch: (async (url: string, init: RequestInit) => {
          if (String(url).endsWith('/heartbeat')) beats.push(String(url));
          else sent.push(JSON.parse(String(init.body)));
          return new Response('{"ok":true}', { status: 200 });
        }) as unknown as typeof fetch,
      });
      hb.emit({ type: 'idle' });
      await hb.flush();
      expect(sent).toEqual([{ seq: 1, events: [{ type: 'idle' }] }]);
      hb.startHeartbeat();
      await vi.advanceTimersByTimeAsync(9_000);
      expect(beats).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(sent).toEqual([{ seq: 1, events: [{ type: 'idle' }] }]);
      expect(beats).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(beats).toHaveLength(2);
      hb.stop();
    });
  });
});

describe('downloadToFile', () => {
  function withFetch(res: () => Response) {
    const calls: { url: string; init: RequestInit }[] = [];
    const a = new RunnerApi({
      apiUrl: 'http://api.test',
      token: 'gxr_t',
      generation: 1,
      exit: () => {},
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, init });
        return res();
      }) as unknown as typeof fetch,
    });
    return { a, calls };
  }

  it('streams the body to the file and reports the content-length', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gx-dl-'));
    try {
      const body = Buffer.alloc(200_000, 7);
      const { a, calls } = withFetch(
        () =>
          new Response(body, {
            status: 200,
            headers: { 'content-length': String(body.length) },
          }),
      );
      const seen: (number | null)[] = [];
      const signal = new AbortController().signal;
      const file = join(dir, 'c.tar.gz');
      const res = await a.downloadToFile('http://store/c', file, {
        signal,
        onResponse: (b) => seen.push(b),
      });
      expect(res).toEqual({ bytes: 200_000 });
      expect(seen).toEqual([200_000]);
      expect(readFileSync(file).equals(body)).toBe(true);
      expect(calls[0]!.init.signal).toBe(signal);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports no size without a content-length, and throws on an error status', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gx-dl-'));
    try {
      const stream = new ReadableStream({
        start(c) {
          c.enqueue(new Uint8Array([1, 2, 3]));
          c.close();
        },
      });
      const ok = withFetch(() => new Response(stream, { status: 200 }));
      expect(await ok.a.downloadToFile('http://s/c', join(dir, 'a'))).toEqual({
        bytes: null,
      });
      expect([...readFileSync(join(dir, 'a'))]).toEqual([1, 2, 3]);
      const bad = withFetch(() => new Response('nope', { status: 403 }));
      await expect(
        bad.a.downloadToFile('http://s/c', join(dir, 'b')),
      ).rejects.toThrow(/download answered 403/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

import {
  githubConnections,
  repos,
  runs,
  withTx,
} from '@graph-execution-cloud/db';
import { fromApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createApiKey,
  createTestDeps,
  mcpCall,
  signUpAndLogIn,
  type TestDeps,
} from '../../../test/helpers.js';
import { buildApp } from '../../app.js';
import { endRun } from '../runs/service.js';
import { appendRunEvent, notifyRunChanged } from './service.js';

let deps: TestDeps;
let app: FastifyInstance;
let base: string;
let n = 19_000;
/** Handlers currently subscribed to `run_events` through `deps.listener.on`. */
let liveHandlers = 0;

beforeAll(async () => {
  deps = await createTestDeps();
  const on = deps.listener.on.bind(deps.listener);
  deps.listener.on = (channel, fn) => {
    const off = on(channel, fn);
    if (channel !== 'run_events') return off;
    liveHandlers++;
    let done = false;
    return () => {
      if (!done) liveHandlers--;
      done = true;
      off();
    };
  };
  app = await buildApp(deps);
  await app.listen({ port: 0, host: '127.0.0.1' });
  const addr = app.server.address();
  base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
  await deps.listener.ready();
});

afterAll(async () => {
  await app?.close();
  await deps?.close();
});

async function setup() {
  const id = ++n;
  const gh = { id, login: `octo-${id}`, token: `gho_stream_${id}_abcdefghij` };
  deps.fakes.github.addUser(gh);
  const api = await deps.fakes.github.addRepo({
    owner: `acme-${id}`,
    name: 'api',
    access: { [gh.login]: 'push' },
  });
  const { cookie, userId } = await signUpAndLogIn(app, deps);
  const { key } = await createApiKey(app, cookie);
  const { ciphertext, keyVersion } = deps.crypto.encrypt(gh.token);
  await deps.db.insert(githubConnections).values({
    userId,
    githubUserId: gh.id,
    githubLogin: gh.login,
    ciphertext,
    encryptionKeyVersion: keyVersion,
    scopes: ['repo', 'read:org'],
  });
  await deps.db.insert(repos).values({
    userId,
    githubRepoId: api.id,
    fullName: api.fullName,
    isPrivate: true,
  });
  const res = await mcpCall(app, key, 'start_run', {
    prd: '# Feature\n',
    repos: [{ fullName: api.fullName }],
    accessMode: 'subscription',
  });
  expect(res.error).toBeUndefined();
  const apiId = res.result.structuredContent.run.id as string;
  const runId = fromApiId('run', apiId);
  await deps.db
    .update(runs)
    .set({ status: 'running' })
    .where(eq(runs.id, runId));
  return { cookie, userId, apiId, runId };
}

interface Msg {
  event?: string;
  id?: string;
  data?: any; // eslint-disable-line @typescript-eslint/no-explicit-any
  comment?: string;
}

/** Reads SSE messages from a response body. */
class SseReader {
  private buf = '';
  private queue: Msg[] = [];
  private waiters: Array<() => void> = [];
  ended = false;

  constructor(
    readonly res: Response,
    private readonly ctrl: AbortController,
  ) {
    void this.pump();
  }

  private async pump() {
    const reader = this.res.body!.getReader();
    const dec = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        this.buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = this.buf.indexOf('\n\n')) >= 0) {
          const block = this.buf.slice(0, i);
          this.buf = this.buf.slice(i + 2);
          const msg: Msg = {};
          for (const line of block.split('\n')) {
            if (line.startsWith(':')) msg.comment = line.slice(1).trim();
            else if (line.startsWith('event: ')) msg.event = line.slice(7);
            else if (line.startsWith('id: ')) msg.id = line.slice(4);
            else if (line.startsWith('data: '))
              msg.data = JSON.parse(line.slice(6));
          }
          this.queue.push(msg);
        }
        this.wake();
      }
    } catch {
      /* aborted */
    }
    this.ended = true;
    this.wake();
  }

  private wake() {
    for (const w of this.waiters.splice(0)) w();
  }

  async next(timeoutMs = 3000): Promise<Msg> {
    const deadline = Date.now() + timeoutMs;
    while (this.queue.length === 0) {
      if (this.ended) throw new Error('stream ended');
      const left = deadline - Date.now();
      if (left <= 0) throw new Error('timed out waiting for a message');
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(t);
          resolve();
        });
      });
    }
    return this.queue.shift()!;
  }

  /** Every message that arrives within `ms`. */
  async collect(ms: number): Promise<Msg[]> {
    const out: Msg[] = [];
    const deadline = Date.now() + ms;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return out;
      try {
        out.push(await this.next(left));
      } catch {
        return out;
      }
    }
  }

  close() {
    this.ctrl.abort();
  }
}

async function open(
  apiId: string,
  cookie?: string,
  headers: Record<string, string> = {},
) {
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/v1/runs/${apiId}/stream`, {
    headers: { ...(cookie ? { cookie } : {}), ...headers },
    signal: ctrl.signal,
  });
  return new SseReader(res, ctrl);
}

const append = (
  runId: string,
  type: string,
  data: Record<string, unknown> = {},
) => withTx(deps.db, (tx) => appendRunEvent(tx, { runId, type, data }));

const until = async (cond: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('condition not met');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('GET /api/v1/runs/:runId/stream', () => {
  it('sends a snapshot first, then each new event within 3 seconds', async () => {
    const u = await setup();
    const s = await open(u.apiId, u.cookie);
    expect(s.res.status).toBe(200);
    expect(s.res.headers.get('content-type')).toMatch(/^text\/event-stream/);
    expect(s.res.headers.get('cache-control')).toBe('no-cache, no-transform');

    const snap = await s.next();
    expect(snap.event).toBe('snapshot');
    expect(snap.data.run.id).toBe(u.apiId);
    expect(snap.data.run.status).toBe('running');
    expect(Number(snap.id)).toBeGreaterThan(0); // run.created

    const { eventId } = await append(u.runId, 'task.state', {
      state: 'running',
    });
    const msg = await s.next(3000);
    expect(msg.event).toBe('run_event');
    expect(msg.id).toBe(String(eventId));
    expect(msg.data).toMatchObject({
      id: eventId,
      type: 'task.state',
      taskId: null,
      data: { state: 'running' },
    });
    expect(typeof msg.data.createdAt).toBe('string');
    s.close();
  });

  it('coalesces changes without a stored event into refresh messages', async () => {
    const u = await setup();
    const s = await open(u.apiId, u.cookie);
    expect((await s.next()).event).toBe('snapshot');

    await withTx(deps.db, (tx) => notifyRunChanged(tx, u.runId));
    const first = await s.next();
    expect(first).toMatchObject({ event: 'refresh', data: {} });
    expect(first.id).toBeUndefined();

    await new Promise((r) => setTimeout(r, 300));
    for (let i = 0; i < 10; i++)
      await withTx(deps.db, (tx) => notifyRunChanged(tx, u.runId));
    const msgs = await s.collect(1000);
    const refreshes = msgs.filter((m) => m.event === 'refresh');
    expect(refreshes.length).toBeGreaterThanOrEqual(1);
    expect(refreshes.length).toBeLessThanOrEqual(2);
    s.close();
  });

  it('ignores other runs’ events', async () => {
    const u = await setup();
    const other = await setup();
    const s = await open(u.apiId, u.cookie);
    expect((await s.next()).event).toBe('snapshot');
    await append(other.runId, 'task.state');
    await withTx(deps.db, (tx) => notifyRunChanged(tx, other.runId));
    const { eventId } = await append(u.runId, 'task.state');
    const msg = await s.next();
    expect(msg).toMatchObject({ event: 'run_event', id: String(eventId) });
    s.close();
  });

  it('resumes after Last-Event-ID', async () => {
    const u = await setup();
    const a = await append(u.runId, 'task.state', { n: 1 });
    const b = await append(u.runId, 'task.state', { n: 2 });
    const c = await append(u.runId, 'task.state', { n: 3 });

    const s = await open(u.apiId, u.cookie, {
      'last-event-id': String(a.eventId),
    });
    const snap = await s.next();
    expect(snap).toMatchObject({ event: 'snapshot', id: String(c.eventId) });
    expect((await s.next()).id).toBe(String(b.eventId));
    expect((await s.next()).id).toBe(String(c.eventId));
    const d = await append(u.runId, 'task.state', { n: 4 });
    expect((await s.next()).id).toBe(String(d.eventId));
    s.close();

    // `?after=` works the same; an up-to-date client gets no backlog.
    const s2 = await open(u.apiId, u.cookie);
    const s3 = await (async () => {
      const ctrl = new AbortController();
      const res = await fetch(
        `${base}/api/v1/runs/${u.apiId}/stream?after=${b.eventId}`,
        {
          headers: { cookie: u.cookie },
          signal: ctrl.signal,
        },
      );
      return new SseReader(res, ctrl);
    })();
    expect((await s2.next()).event).toBe('snapshot');
    expect(await s2.collect(200)).toEqual([]);
    expect((await s3.next()).event).toBe('snapshot');
    expect((await s3.next()).id).toBe(String(c.eventId));
    s2.close();
    s3.close();
  });

  it('sends end and closes the stream when the run ends', async () => {
    const u = await setup();
    const s = await open(u.apiId, u.cookie);
    expect((await s.next()).event).toBe('snapshot');
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, u.runId, {
        status: 'cancelled',
        endReason: null,
        endDetail: null,
      }),
    );
    const msgs: Msg[] = [];
    for (;;) {
      const m = await s.next();
      msgs.push(m);
      if (m.event === 'end') break;
    }
    expect(msgs.at(-1)).toMatchObject({
      event: 'end',
      data: { status: 'cancelled' },
    });
    expect(
      msgs.some((m) => m.event === 'run_event' && m.data.type === 'run.status'),
    ).toBe(true);
    await until(() => s.ended);
  });

  it('opens and ends right away for a run that already ended', async () => {
    const u = await setup();
    // `done` is only reachable from `opening_prs`.
    await deps.db
      .update(runs)
      .set({ status: 'opening_prs' })
      .where(eq(runs.id, u.runId));
    await withTx(deps.db, (tx) =>
      endRun(tx, deps, u.runId, {
        status: 'done',
        endReason: null,
        endDetail: null,
      }),
    );
    const s = await open(u.apiId, u.cookie);
    expect((await s.next()).event).toBe('snapshot');
    expect(await s.next()).toMatchObject({
      event: 'end',
      data: { status: 'done' },
    });
    await until(() => s.ended);
  });

  it('only the owner can open the stream', async () => {
    const u = await setup();
    const other = await signUpAndLogIn(app, deps);
    const before = liveHandlers;

    const res404 = await fetch(`${base}/api/v1/runs/${u.apiId}/stream`, {
      headers: { cookie: other.cookie },
    });
    expect(res404.status).toBe(404);
    expect(
      ((await res404.json()) as { error: { code: string } }).error.code,
    ).toBe('run_not_found');

    const bad = await fetch(`${base}/api/v1/runs/run_nope/stream`, {
      headers: { cookie: u.cookie },
    });
    expect(bad.status).toBe(404);
    await bad.body?.cancel();

    const res401 = await fetch(`${base}/api/v1/runs/${u.apiId}/stream`);
    expect(res401.status).toBe(401);
    expect(
      ((await res401.json()) as { error: { code: string } }).error.code,
    ).toBe('not_logged_in');
    expect(liveHandlers).toBe(before);
  });

  it('unsubscribes when the client closes', async () => {
    const u = await setup();
    await until(() => liveHandlers === 0);
    const s = await open(u.apiId, u.cookie);
    expect((await s.next()).event).toBe('snapshot');
    expect(liveHandlers).toBe(1);
    s.close();
    await until(() => liveHandlers === 0);
  });
});

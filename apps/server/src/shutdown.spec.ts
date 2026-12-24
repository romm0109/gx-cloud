import { runs } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import {
  createTestDeps,
  signUpAndLogIn,
  type TestDeps,
} from '../test/helpers.js';
import { seedRun, seedSandbox } from '../test/runs.js';
import { buildApp } from './app.js';
import { resetDrain } from './lib/drain.js';
import { stopApi } from './main.js';

/** PRD R6: stopping the API ends open SSE streams and command long polls instead of waiting on them. */

let deps: TestDeps;
let app: FastifyInstance | undefined;

beforeAll(async () => {
  deps = await createTestDeps();
});
afterEach(async () => {
  resetDrain();
  await app?.close();
  app = undefined;
});
afterAll(async () => {
  await deps?.close();
});

/** Reads a whole streamed body, block by block (SSE messages end with a blank line). */
function readBlocks(res: Response) {
  const blocks: string[] = [];
  let ended = false;
  const done = (async () => {
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    try {
      for (;;) {
        const { value, done: last } = await reader.read();
        if (last) break;
        buf += dec.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          blocks.push(buf.slice(0, i));
          buf = buf.slice(i + 2);
        }
      }
    } finally {
      ended = true;
    }
  })();
  return { blocks, done, isEnded: () => ended };
}

describe('stopApi', () => {
  it('ends an open SSE stream (without end) and answers a command long poll', async () => {
    app = await buildApp(deps);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const base = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
    await deps.listener.ready();

    const { cookie, userId } = await signUpAndLogIn(app, deps);
    const { run } = await seedRun(deps, { status: 'running' });
    await deps.db.update(runs).set({ userId }).where(eq(runs.id, run.id));
    const { token } = await seedSandbox(deps, run.id);

    const stream = await fetch(
      `${base}/api/v1/runs/${toApiId('run', run.id)}/stream`,
      { headers: { cookie } },
    );
    expect(stream.status).toBe(200);
    const sse = readBlocks(stream);
    await vi.waitFor(() =>
      expect(sse.blocks.some((b) => b.includes('event: snapshot'))).toBe(true),
    );

    // The long poll registers its closer right after subscribing to sign-in codes.
    const subscribe = vi.spyOn(deps.signInRelay, 'subscribe');
    const poll = fetch(`${base}/runner/v1/commands?wait=25`, {
      headers: { authorization: `Bearer ${token}` },
    });
    await vi.waitFor(() =>
      expect(subscribe).toHaveBeenCalledWith(run.id, expect.any(Function)),
    );
    subscribe.mockRestore();

    const app0 = app;
    app = undefined;
    const warn = vi.spyOn(deps.logger, 'warn');
    const stopped = stopApi(app0, deps.logger);

    const res = await poll;
    expect(res.status).toBe(200);
    expect(((await res.json()) as { commands: unknown[] }).commands).toEqual([]);
    await sse.done;
    expect(sse.isEnded()).toBe(true);
    expect(sse.blocks.some((b) => b.includes('event: end'))).toBe(false);
    await stopped;
    // `close()` finished without cutting connections.
    expect(warn).not.toHaveBeenCalled();
  });
});

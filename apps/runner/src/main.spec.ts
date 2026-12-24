import { RunnerApiError } from './api.js';
import { log } from './log.js';
import type { RunnerContext } from './context.js';
import {
  HELLO_RETRY_MS,
  SIGTERM_EXIT_CODE,
  SIGTERM_SAVE_TIMEOUT_MS,
  helloWithRetry,
  sigtermHandler,
} from './main.js';

const MIN = 60_000;
const CONFIG = { ok: true } as unknown as Awaited<ReturnType<typeof helloWithRetry>>;

/** A `RunnerApi` whose `hello` fails with `fail()` until `okAt` (ms since the start), if ever. */
function stubApi(fail: () => Error, okAt = Infinity) {
  const start = Date.now();
  const api = {
    calls: 0,
    async hello() {
      api.calls++;
      if (Date.now() - start >= okAt) return CONFIG;
      throw fail();
    },
  };
  return api;
}

describe('helloWithRetry', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(log, 'warn').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('retries an unreachable API past 2 minutes and succeeds at minute 29', async () => {
    const api = stubApi(() => new TypeError('fetch failed'), 29 * MIN);
    let done = false;
    const hello = helloWithRetry(api).then((c) => {
      done = true;
      return c;
    });
    await vi.advanceTimersByTimeAsync(3 * MIN);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(26 * MIN - 1);
    expect(done).toBe(false);
    // The backoff is capped at 10 s: the next try comes within that.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(done).toBe(true);
    expect(await hello).toBe(CONFIG);
    expect(api.calls).toBeGreaterThan(29 * 6 - 10);
  });

  it('retries a 5xx, and throws the error once 30 minutes have passed', async () => {
    const api = stubApi(() => new RunnerApiError(503, 'down', '/runner/v1/hello'));
    let error: unknown;
    const hello = helloWithRetry(api).catch((err: unknown) => {
      error = err;
    });
    await vi.advanceTimersByTimeAsync(HELLO_RETRY_MS - MIN);
    expect(error).toBeUndefined();
    await vi.advanceTimersByTimeAsync(MIN + 10_000);
    await hello;
    expect(error).toBeInstanceOf(RunnerApiError);
    expect((error as RunnerApiError).status).toBe(503);
  });

  it("doesn't retry a 401", async () => {
    const api = stubApi(() => new RunnerApiError(401, 'bad token', '/runner/v1/hello'));
    await expect(helloWithRetry(api)).rejects.toMatchObject({ status: 401 });
    expect(api.calls).toBe(1);
  });
});

describe('sigtermHandler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(log, 'warn').mockImplementation(() => {});
    vi.spyOn(log, 'info').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function fakeCtx(phase?: string) {
    const flush = vi.fn(async () => {});
    return {
      ctx: { state: { phase }, api: { flush } } as unknown as RunnerContext,
      flush,
    };
  }

  it('saves a checkpoint, flushes it, then exits', async () => {
    const { ctx, flush } = fakeCtx('running');
    const order: string[] = [];
    const save = vi.fn(async () => {
      order.push('save');
    });
    flush.mockImplementation(async () => {
      order.push('flush');
    });
    const exit = vi.fn((code: number) => {
      order.push(`exit:${code}`);
    });
    await sigtermHandler({ ctx: () => ctx, exit, save })();
    expect(save).toHaveBeenCalledWith(ctx);
    expect(order).toEqual(['save', 'flush', `exit:${SIGTERM_EXIT_CODE}`]);
  });

  it('exits without saving before the runner has a phase', async () => {
    const { ctx } = fakeCtx(undefined);
    const save = vi.fn(async () => {});
    const exit = vi.fn();
    await sigtermHandler({ ctx: () => ctx, exit, save })();
    expect(save).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(SIGTERM_EXIT_CODE);
  });

  it('exits anyway when the save fails', async () => {
    const { ctx } = fakeCtx('running');
    const exit = vi.fn();
    await sigtermHandler({
      ctx: () => ctx,
      exit,
      save: async () => {
        throw new Error('upload failed');
      },
    })();
    expect(exit).toHaveBeenCalledWith(SIGTERM_EXIT_CODE);
  });

  it('exits once the bounded wait is over, well under the 60 s kill-after', async () => {
    expect(SIGTERM_SAVE_TIMEOUT_MS).toBeLessThanOrEqual(45_000);
    const { ctx } = fakeCtx('running');
    const exit = vi.fn();
    const done = sigtermHandler({
      ctx: () => ctx,
      exit,
      save: () => new Promise(() => {}),
    })();
    await vi.advanceTimersByTimeAsync(SIGTERM_SAVE_TIMEOUT_MS - 1);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await done;
    expect(exit).toHaveBeenCalledWith(SIGTERM_EXIT_CODE);
  });

  it('exits at once on a second signal while the save runs', async () => {
    const { ctx } = fakeCtx('running');
    const exit = vi.fn();
    const handler = sigtermHandler({
      ctx: () => ctx,
      exit,
      save: () => new Promise(() => {}),
    });
    void handler();
    await handler();
    expect(exit).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(SIGTERM_EXIT_CODE);
  });
});

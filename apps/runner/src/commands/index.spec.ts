import type { RunnerCommand } from '@graph-execution-cloud/contracts';
import type { RunnerContext } from '../context.js';
import { COMMAND_HANDLERS, recordServerTime, startCommandLoop } from './index.js';

function fakeCtx(batches: RunnerCommand[][]) {
  const acked: string[] = [];
  const exits: number[] = [];
  const emitted: unknown[] = [];
  let flushed = 0;
  const api = {
    pollCommands: vi.fn(async () => {
      const next = batches.shift();
      if (next) return next;
      await new Promise((r) => setTimeout(r, 20));
      return [];
    }),
    emit: vi.fn((e: unknown) => {
      emitted.push(e);
    }),
    ack: vi.fn(async (id: string, _body?: unknown) => {
      acked.push(id);
    }),
    flush: vi.fn(async () => {
      flushed++;
    }),
    exit: vi.fn((code: number) => {
      exits.push(code);
    }),
  };
  return {
    ctx: { api } as unknown as RunnerContext,
    acked,
    emitted,
    exits,
    flushed: () => flushed,
  };
}

describe('startCommandLoop', () => {
  it('acks unknown commands and exits 0 on shutdown after flushing', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const f = fakeCtx([
      [
        {
          id: 'a',
          type: 'not_a_command',
          payload: {},
        } as unknown as RunnerCommand,
      ],
      [{ id: 'b', type: 'shutdown', payload: {} }],
    ]);
    const loop = startCommandLoop(f.ctx, { waitSeconds: 0 });
    const end = Date.now() + 2000;
    while (f.acked.length < 2 && Date.now() < end)
      await new Promise((r) => setTimeout(r, 10));
    loop.stop();
    await loop.done;
    expect(f.acked).toEqual(['a', 'b']);
    expect(f.exits).toEqual([0]);
    expect(f.flushed()).toBe(1);
  });

  it('acks a throwing handler with an error and emits an ours error', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const original = COMMAND_HANDLERS.prepare_pause;
    COMMAND_HANDLERS.prepare_pause = async () => {
      throw new Error('boom');
    };
    try {
      const f = fakeCtx([
        [{ id: 'x', type: 'prepare_pause', payload: {} }],
      ]);
      const loop = startCommandLoop(f.ctx, { waitSeconds: 0 });
      const end = Date.now() + 2000;
      while (f.acked.length < 1 && Date.now() < end)
        await new Promise((r) => setTimeout(r, 10));
      loop.stop();
      await loop.done;
      expect(f.acked).toEqual(['x']);
      expect(f.emitted).toEqual([
        {
          type: 'error',
          kind: 'ours',
          step: 'command:prepare_pause',
          cause: 'boom',
        },
      ]);
    } finally {
      COMMAND_HANDLERS.prepare_pause = original;
    }
  });
});

describe('recordServerTime', () => {
  beforeEach(() => vi.useFakeTimers({ now: Date.parse('2026-12-02T10:00:00Z') }));
  afterEach(() => vi.useRealTimers());

  it('keeps the server’s clock offset and its AI reset time from a long poll; null clears the reset', () => {
    const ctx = { state: {} } as unknown as RunnerContext;
    recordServerTime(ctx, { now: '2026-12-02T12:00:00Z', aiResetsAt: '2026-12-02T14:00:00Z' });
    expect(ctx.state.serverOffsetMs).toBe(2 * 3_600_000);
    expect(ctx.state.aiResetsAt).toEqual(new Date('2026-12-02T14:00:00Z'));
    recordServerTime(ctx, { now: '2026-12-02T10:00:01Z', aiResetsAt: null });
    expect(ctx.state.serverOffsetMs).toBe(1_000);
    expect(ctx.state.aiResetsAt).toBeUndefined();
    // An answer without the fields leaves them.
    recordServerTime(ctx, {});
    expect(ctx.state.serverOffsetMs).toBe(1_000);
  });
});

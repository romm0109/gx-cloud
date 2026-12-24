import type { RunnerEvent } from '@graph-execution-cloud/contracts';
import type { RelayHandle } from '../relay/tunnel.js';
import { tempDir, testContext } from '../test/helpers.js';
import { AiGaveUpError } from '../ai-unavailable.js';
import { handleCancel } from '../commands/stops.js';
import { mainJobPhase, runPhases } from './index.js';
import { runPhase } from './run.js';

const tmp = tempDir();
afterAll(() => tmp.cleanup());

function plannedContext(provider: 'claude' | 'codex', accessMode: 'api_key' | 'subscription') {
  const t = testContext({ workdir: tmp.dir, repos: [] });
  t.ctx.config = { ...t.ctx.config, provider, accessMode, job: 'main' };
  t.ctx.state.slices = [{ seq: 1, title: 'S', summary: 's', parentSeq: null, repos: [] }];
  return t;
}

/** A relay that only records being stopped. */
function fakeRelay(): RelayHandle & { stopNow(): void } {
  let stop!: () => void;
  const stopped = new Promise<void>((r) => (stop = r));
  return {
    stop: () => stop(),
    stopNow: () => stop(),
    stopped,
    isOpen: () => true,
    onServed: null,
  };
}

const of = (events: RunnerEvent[], type: RunnerEvent['type']) =>
  events.filter((e) => e.type === type);

describe('mainJobPhase', () => {
  it('a Claude subscription run reports job_finished, then stays up as the relay until stopped', async () => {
    const { ctx, events } = plannedContext('claude', 'subscription');
    const relay = fakeRelay();
    ctx.relay = relay;
    const ran: string[] = [];
    let done = false;
    const phases = runPhases(ctx, [mainJobPhase, async () => void ran.push('run')]).then(
      () => (done = true),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(of(events, 'job_finished')).toHaveLength(1);
    expect(done).toBe(false);
    relay.stopNow();
    await phases;
    // No slice is built here: the slices have their own sandboxes.
    expect(ran).toEqual([]);
    expect(ctx.state.jobDone).toBe(true);
  });

  it('a Codex subscription run reports job_finished, then builds only what the server sends, until shutdown', async () => {
    const { ctx, events } = plannedContext('codex', 'subscription');
    const ran: string[] = [];
    let done = false;
    const phases = runPhases(ctx, [mainJobPhase, async () => void ran.push('run')]).then(
      () => (done = true),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(of(events, 'job_finished')).toHaveLength(1);
    expect(done).toBe(false);
    ctx.mainSteps!.stop();
    await phases;
    // The run phase never runs over every slice: `build_slice` builds one at a time.
    expect(ran).toEqual([]);
  });

  it('an API key run reports job_finished and ends', async () => {
    const { ctx, events } = plannedContext('claude', 'api_key');
    await runPhases(ctx, [mainJobPhase]);
    expect(of(events, 'job_finished')).toHaveLength(1);
    expect(ctx.state.jobDone).toBe(true);
  });
});

describe('runPhases after an agent gave up waiting for the AI provider', () => {
  it('sends no error, keeps going until the server stops the run, then runs only the phases that report the work', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    onTestFinished(() => void vi.useRealTimers());
    const { ctx, events } = testContext({ workdir: tmp.dir, repos: [] });
    const ran: string[] = [];
    let settled = false;
    const phases = runPhases(ctx, [
      async () => {
        throw new AiGaveUpError('Gave up waiting for the AI provider (planner): API Error: 429', 'planner');
      },
      async () => void ran.push('next'),
      runPhase,
    ]).then(() => (settled = true));
    await vi.waitFor(() => expect(ctx.state.aiUnavailable).toBe(true));
    expect(settled).toBe(false);
    // The server ends the run through its cancel path.
    await handleCancel(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    await phases;
    expect(ran).toEqual([]);
    expect(ctx.state.phase).toBe('running');
    expect(events.map((e) => e.type)).not.toContain('error');
  });
});

import type { Provider } from '@graph-execution-cloud/contracts';
import { AgentCliError, type CliRunOptions } from '../agents/cli-process.js';
import { createCliProbe } from './cli-probe.js';

const NOW = new Date('2026-12-02T10:00:00Z');

beforeEach(() => {
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

/** A probe whose CLI run answers with `outcome` (a string reply, or an error to throw). */
function probeWith(provider: Provider, outcome: string | Error) {
  const calls: { provider: Provider; opts: CliRunOptions }[] = [];
  const probe = createCliProbe({
    provider,
    model: 'light',
    home: '/home/agent',
    now: () => NOW,
    run: async (p, opts) => {
      calls.push({ provider: p, opts });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  });
  return { probe, calls };
}

describe('createCliProbe', () => {
  it('runs the run’s CLI once with a one-word prompt, no tools, the light model and the agent’s home; a reply is ok', async () => {
    const { probe, calls } = probeWith('codex', 'OK');
    expect(await probe()).toEqual({ ok: true });
    expect(calls).toEqual([
      {
        provider: 'codex',
        opts: expect.objectContaining({ tools: 'none', model: 'light', home: '/home/agent' }),
      },
    ]);
  });

  it('Codex’s usage limit (its error event) is unavailable, with the reset it names', async () => {
    const { probe } = probeWith(
      'codex',
      new AgentCliError(
        'codex failed (exit 1): {"type":"error","error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":5400}}',
      ),
    );
    expect(await probe()).toEqual({ ok: false, resetsAt: new Date('2026-12-02T11:30:00Z') });
  });

  it('Claude Code’s usage limit is unavailable, with the reset it names', async () => {
    const { probe } = probeWith(
      'claude',
      new AgentCliError('claude failed (exit 1): Claude AI usage limit reached|1796306400'),
    );
    expect(await probe()).toEqual({ ok: false, resetsAt: new Date('2026-12-03T14:00:00Z') });
  });

  it('a 429 is unavailable with its status; any other failure answers ok (the agents’ own problem)', async () => {
    expect(await probeWith('claude', new AgentCliError('claude failed (exit 1): API Error: 429 {}')).probe()).toEqual({
      ok: false,
      status: 429,
    });
    expect(await probeWith('claude', new AgentCliError('claude failed (exit 1): Invalid model')).probe()).toEqual({
      ok: true,
    });
    expect(await probeWith('codex', new Error('spawn codex ENOENT')).probe()).toEqual({ ok: true });
  });
});

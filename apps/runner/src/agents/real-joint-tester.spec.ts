import { fakeClaude } from '../test/fake-claude.js';

const claude = vi.hoisted(() => ({ fake: null as ReturnType<typeof import('../test/fake-claude.js').fakeClaude> | null }));
// `codex` is the real fake binary on PATH (`fake-codex.ts`); everything else is `fake-claude`.
vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...a: Parameters<ReturnType<typeof fakeClaude>['spawn']>) =>
      a[0] === 'codex' ? (actual.spawn as (...x: unknown[]) => unknown)(...a) : claude.fake!.spawn(...a),
  };
});

import type { EngineTestCase } from '../engine/types.js';
import { RealJointTester } from './real-joint-tester.js';
import { AiGaveUpError } from '../ai-unavailable.js';
import { AiWait } from '../engine/ai-wait.js';
import { fakeCodex } from '../test/fake-codex.js';

const cases: EngineTestCase[] = [
  { id: 'TP-3', title: 'Checkout end to end', steps: ['cd repos/api && npm start', 'cd repos/web && npm start', 'Pay'], expected: 'Order shows paid', repoDir: null },
  { id: 'TP-4', title: 'Refund', steps: ['Refund the order'], expected: 'Order shows refunded', repoDir: null },
];
const input = () => ({
  jointDir: '/work/joint',
  repos: [{ name: 'api', dir: '/work/repos/acme/api' }, { name: 'web', dir: '/work/repos/acme/web' }],
  cases,
  spec: '# Checkout',
  env: { STRIPE_KEY: 'sk_test_secret' },
  signal: new AbortController().signal,
});

beforeEach(() => {
  claude.fake = fakeClaude();
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
});
afterEach(() => vi.restoreAllMocks());

describe('RealJointTester', () => {
  it('runs Claude with tools in the joint folder and maps its verdicts, redacting secrets', async () => {
    claude.fake!.replies.push(JSON.stringify({ cases: [{ id: 'TP-3', verdict: 'fail', evidence: 'Paid with sk_test_secret, got 500' }] }));
    const results = await new RealJointTester({ timeoutMs: 5000 }).test(input());
    expect(results).toEqual([
      { id: 'TP-3', title: 'Checkout end to end', repoDir: null, verdict: 'fail', note: 'Paid with ••••, got 500' },
      { id: 'TP-4', title: 'Refund', repoDir: null, verdict: 'blocked', note: 'The joint tester didn’t check it' },
    ]);
    const call = claude.fake!.calls[0]!;
    expect(call.opts.cwd).toBe('/work/joint');
    expect(call.args).toContain('--dangerously-skip-permissions');
    expect(call.args[1]).toContain('TP-3: Checkout end to end');
    expect(call.args[1]).toContain('`repos/web/`');
    expect(call.opts.env?.STRIPE_KEY).toBe('sk_test_secret');
  });

  it('runs on the model it is given (the run’s strong model)', async () => {
    claude.fake!.replies.push(JSON.stringify({ cases: [] }));
    await new RealJointTester({ timeoutMs: 5000, model: 'claude-opus-5-5' }).test(input());
    const args = claude.fake!.calls[0]!.args;
    expect(args[args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
  });

  it('runs codex exec with tools, the strong model and the test secrets on a Codex run, never claude', async () => {
    const codex = fakeCodex();
    codex.install();
    try {
      codex.reply(JSON.stringify({ cases: [{ id: 'TP-3', verdict: 'pass' }] }));
      const results = await new RealJointTester({ timeoutMs: 10_000, provider: 'codex', model: 'gpt-5.5' }).test({
        ...input(),
        jointDir: codex.dir,
      });
      expect(results[0]).toMatchObject({ id: 'TP-3', verdict: 'pass' });
      const [call] = codex.execCalls();
      expect(call!.argv[call!.argv.indexOf('--model') + 1]).toBe('gpt-5.5');
      expect(call!.argv).toContain('--dangerously-bypass-approvals-and-sandbox');
      expect(call!.stdin).toContain('TP-3: Checkout end to end');
      expect(call!.env.STRIPE_KEY).toBe('sk_test_secret');
      expect(claude.fake!.calls).toEqual([]);
    } finally {
      codex.cleanup();
    }
  });

  it('reports every case blocked when Claude fails or replies nonsense', async () => {
    claude.fake!.replies.push({ raw: '', code: 1, stderr: 'boom' }, 'not json');
    const t = new RealJointTester({ timeoutMs: 5000 });
    expect((await t.test(input())).map((r) => [r.verdict, r.note])).toEqual([
      ['blocked', expect.stringContaining('The joint tester couldn’t run')],
      ['blocked', expect.stringContaining('The joint tester couldn’t run')],
    ]);
    expect((await t.test(input())).map((r) => r.note)).toEqual([
      'The joint tester’s reply couldn’t be read',
      'The joint tester’s reply couldn’t be read',
    ]);
  });

  it('stops when the AI provider stays unavailable: the AiGaveUpError goes up, no blocked verdicts', async () => {
    claude.fake!.replies.push({ raw: '', code: 1, stderr: 'Claude AI usage limit reached|1796306400' });
    const aiWait = new AiWait({
      now: () => new Date('2026-12-02T10:00:00Z'),
      sleep: async () => {},
      probe: async () => ({ ok: true }),
      serverResetsAt: () => undefined,
      emit: () => {},
      stopped: () => false,
    });
    const t = new RealJointTester({ timeoutMs: 5000, aiWait: () => aiWait });
    await expect(t.test(input())).rejects.toBeInstanceOf(AiGaveUpError);
  });
});

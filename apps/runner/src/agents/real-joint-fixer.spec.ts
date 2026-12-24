import { fakeClaude } from '../test/fake-claude.js';

const claude = vi.hoisted(() => ({
  fake: null as ReturnType<typeof import('../test/fake-claude.js').fakeClaude> | null,
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: (...a: Parameters<ReturnType<typeof fakeClaude>['spawn']>) =>
    claude.fake!.spawn(...a),
}));

import { RealJointFixer } from './real-joint-fixer.js';

beforeEach(() => {
  claude.fake = fakeClaude();
});

describe('RealJointFixer', () => {
  it('runs the strong model with tools in the joint folder, with the failing cases and their evidence', async () => {
    claude.fake!.replies.push('Fixed the API.');
    await new RealJointFixer({ model: 'claude-opus-5-5' }).fix({
      jointDir: '/work/joint',
      repos: [{ name: 'api', dir: '/work/repos/acme/api' }],
      failures: [
        { id: 'TP-3', title: 'Checkout end to end', repoDir: null, verdict: 'fail', note: 'Got 500 on pay' },
      ],
      spec: '# Checkout',
      env: { STRIPE_KEY: 'sk_test_secret' },
      signal: new AbortController().signal,
    });
    const call = claude.fake!.calls[0]!;
    expect(call.opts.cwd).toBe('/work/joint');
    expect(call.args).toContain('--dangerously-skip-permissions');
    expect(call.args[call.args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
    expect(call.args[1]).toContain('TP-3: Checkout end to end');
    expect(call.args[1]).toContain('Got 500 on pay');
    expect(call.args[1]).toContain('`repos/api/`');
  });
});

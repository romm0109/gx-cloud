import { fakeClaude } from '../test/fake-claude.js';

const claude = vi.hoisted(() => ({
  fake: null as ReturnType<typeof import('../test/fake-claude.js').fakeClaude> | null,
}));
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: (...a: Parameters<ReturnType<typeof fakeClaude>['spawn']>) =>
    claude.fake!.spawn(...a),
}));

import { RealConflictResolver, CONFLICT_RESOLVER_TIMEOUT_MS } from './real-conflict-resolver.js';
import { createAgents } from './index.js';

beforeEach(() => {
  claude.fake = fakeClaude();
});

describe('RealConflictResolver', () => {
  it('runs the strong model with tools in the repo folder, with the conflicted files in the prompt', async () => {
    claude.fake!.replies.push('Kept both changes.');
    await new RealConflictResolver({
      workdir: '/work',
      model: 'claude-opus-5-5',
      secrets: () => [],
    }).resolve({ repoDir: '/work/repo', prd: '# Checkout', conflictedFiles: ['src/a.ts', 'src/b.ts'] });
    const call = claude.fake!.calls[0]!;
    expect(call.opts.cwd).toBe('/work/repo');
    expect(call.args).toContain('--dangerously-skip-permissions');
    expect(call.args[call.args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
    expect(call.args[1]).toContain('`src/a.ts`');
    expect(call.args[1]).toContain('`src/b.ts`');
    expect(call.args[1]).toContain('# Checkout');
    expect(call.args[1]).toContain('/work/repo');
    expect(CONFLICT_RESOLVER_TIMEOUT_MS).toBe(15 * 60_000);
  });

  it('is the production resolver on real runs; the fake one is only for the fake engine', () => {
    const real = createAgents({ ENGINE: 'real' } as never, null, {
      workdir: '/w',
      config: () => ({ strongModel: 'm', prd: 'p' }) as never,
      secrets: () => [],
    });
    expect(real.conflictResolver).toBeInstanceOf(RealConflictResolver);
  });
});

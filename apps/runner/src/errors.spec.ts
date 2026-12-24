import { classify, UserError } from './errors.js';
import { runPhases } from './phases/index.js';
import type { RunnerContext } from './context.js';

describe('classify', () => {
  it('treats an unclassified throw in a phase as ours, naming the phase', async () => {
    const boom = new Error('disk full');
    const planPhase = async () => {
      throw boom;
    };
    await expect(
      runPhases({} as RunnerContext, [planPhase]),
    ).rejects.toBe(boom);
    expect(classify(boom, 'runner')).toEqual({
      kind: 'ours',
      step: 'plan',
      cause: 'disk full',
    });
  });

  it('keeps the kind of a classified error', () => {
    expect(classify(new UserError('npm failed', 'setup'), 'x')).toMatchObject({
      kind: 'user',
      step: 'setup',
    });
  });
});

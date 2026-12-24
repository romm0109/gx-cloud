import type { RunnerContext } from '../context.js';
import { crashDue } from './crash.js';

const ctx = (
  generation: number,
  over: { job?: 'main' | 'slice'; sliceSeq?: number } = {},
) =>
  ({
    scenario: {
      taskSeconds: 1,
      crashSandbox: { job: 'slice', sliceSeq: 2, times: 2 },
    },
    config: {
      job: over.job ?? 'slice',
      generation,
      slice: { seq: over.sliceSeq ?? 2 },
    },
  }) as unknown as RunnerContext;

describe('crashDue', () => {
  it('crashes once per generation, up to `times` generations', () => {
    expect([1, 2, 3].map((g) => crashDue(ctx(g)))).toEqual([true, true, false]);
  });

  it('only the named job and slice crash', () => {
    expect(crashDue(ctx(1, { sliceSeq: 1 }))).toBe(false);
    expect(crashDue(ctx(1, { job: 'main' }))).toBe(false);
  });

  it('never crashes without the scenario', () => {
    const c = ctx(1);
    c.scenario = null;
    expect(crashDue(c)).toBe(false);
  });
});

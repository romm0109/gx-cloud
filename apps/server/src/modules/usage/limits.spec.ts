import {
  limitsFor,
  limitsView,
  PLAN_LIMITS,
  PLANS,
  planLabel,
  planOf,
  utcDay,
} from './limits.js';

const H = 3_600_000;

describe('plan limits', () => {
  it('has the plans free and internal', () => {
    expect([...PLANS]).toEqual(['free', 'internal']);
    expect(Object.keys(PLAN_LIMITS)).toEqual(['free', 'internal']);
  });

  it('reads pro, max and unknown plans as free', () => {
    for (const plan of ['pro', 'max', 'enterprise', '']) {
      expect(planOf(plan)).toBe('free');
      expect(limitsFor(plan)).toBe(PLAN_LIMITS.free);
      expect(planLabel(plan)).toBe('Free');
    }
    expect(planOf('internal')).toBe('internal');
  });

  it('has the limits per plan', () => {
    const pick = ({
      activeRuns,
      agentsAtOnce,
      answerWindowMs,
      reposPerRun,
      historyDays,
    }: (typeof PLAN_LIMITS)['free']) => [
      activeRuns,
      agentsAtOnce,
      answerWindowMs / H,
      reposPerRun,
      historyDays,
    ];
    expect(pick(PLAN_LIMITS.free)).toEqual([3, 3, 3, 7, 30]);
    expect(pick(PLAN_LIMITS.internal)).toEqual([5, 5, 24, 7, 30]);
    expect(PLAN_LIMITS.free).not.toHaveProperty('dailyMs');
    expect(['free', 'internal'].map(planLabel)).toEqual(['Free', 'Internal']);
  });

  it('shows the limits in minutes, without hours a day', () => {
    expect(limitsView(PLAN_LIMITS.free)).toEqual({
      activeRuns: 3,
      reposPerRun: 7,
      agentsAtOnce: 3,
      answerWindowMinutes: 180,
    });
  });

  it('computes the UTC day', () => {
    expect(utcDay(new Date('2026-11-19T23:59:59Z'))).toBe('2026-11-19');
    expect(utcDay(new Date('2026-11-20T00:00:00Z'))).toBe('2026-11-20');
  });
});

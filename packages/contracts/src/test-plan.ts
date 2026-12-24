import { z } from 'zod';

/**
 * The live tester's final verdicts on the run's test plan (PRD §7.4): sent by the runner in
 * `finished`, stored on the run and shown on the run page and in each PR.
 */

/**
 * `waived`: the case failed, and the arbiter or the user accepted how it works now (graph-execution's
 * test-escalation spec). It never blocks a repo, and it is never counted as passed.
 */
export const TEST_VERDICTS = ['pass', 'fail', 'blocked', 'waived'] as const;
export const TestVerdict = z.enum(TEST_VERDICTS);
export type TestVerdict = z.infer<typeof TestVerdict>;

/** `joint`: a case that checks several repos together. */
export const JOINT_REPO = 'joint';

export const TestPlanCaseResult = z.object({
  id: z.string(),
  title: z.string(),
  /** The repo's full name (`acme/api`), or `joint`. */
  repo: z.string(),
  verdict: TestVerdict,
  /** The slice (`seq`) the case belongs to, on sliced runs (stacked-slices PRD §7.2). */
  slice: z.number().int().optional(),
  /** The tester's evidence, why the case wasn't checked, or why it was waived. */
  note: z.string().optional(),
});
export type TestPlanCaseResult = z.infer<typeof TestPlanCaseResult>;

export const TestPlanResult = z.object({
  passed: z.number().int().min(0),
  failed: z.number().int().min(0),
  blocked: z.number().int().min(0),
  /** Absent in results from before `waived` existed: none waived. */
  waived: z.number().int().min(0).optional(),
  cases: z.array(TestPlanCaseResult),
});
export type TestPlanResult = z.infer<typeof TestPlanResult>;

/** The counts of some case results. */
export function testPlanResult(cases: TestPlanCaseResult[]): TestPlanResult {
  const count = (v: TestVerdict) => cases.filter((c) => c.verdict === v).length;
  return {
    passed: count('pass'),
    failed: count('fail'),
    blocked: count('blocked'),
    waived: count('waived'),
    cases,
  };
}

/** `Test plan: 5/7 passed (1 blocked, 1 waived)`, as graph-execution's summary says it. */
export function testPlanSummary(plan: TestPlanResult): string {
  const total = plan.cases.length;
  const extra = [
    plan.failed ? `${plan.failed} failed` : null,
    plan.blocked ? `${plan.blocked} blocked` : null,
    plan.waived ? `${plan.waived} waived` : null,
  ].filter(Boolean);
  return `Test plan: ${plan.passed}/${total} passed${extra.length ? ` (${extra.join(', ')})` : ''}`;
}

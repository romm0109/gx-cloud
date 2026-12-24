import { z } from 'zod';
import { log } from '../log.js';

/**
 * Fake scenarios: an optional HTML comment in the PRD that scripts a run for the fake
 * planner, setup agent, engine and arbiter (implementation guide §11), for example
 * `<!-- gx-fake: {"tasks": 3, "escalate": {"task": 2, "category": "spec"}, "taskSeconds": 1} -->`.
 */

const SCENARIO_RE = /<!--\s*gx-fake:\s*(\{[\s\S]*?\})\s*-->/;

export const FakeEscalation = z.object({
  /** 1-based task number. */
  task: z.number().int().min(1),
  category: z.enum(['plan', 'spec', 'code']),
  reason: z.string().optional(),
  /** Forces the fake arbiter to ask the user or to decide alone, whatever the autonomy. */
  arbiter: z.enum(['ask', 'decide']).optional(),
});
export type FakeEscalation = z.infer<typeof FakeEscalation>;

/**
 * An escalation of a review step (graph-execution 2.0.8): `@tester` (a test plan case contradicts
 * the spec) or `@review` (the fix passes ran out). The fake engine raises it once its reviewers ran.
 */
export const FakeReviewEscalation = z.object({
  node: z.enum(['@tester', '@review']),
  /** The review findings behind it, e.g. `plan-TP-1`. */
  findings: z.array(z.string().min(1)),
  /** The test cases it is about; defaults to the findings without their `plan-` prefix. */
  cases: z.array(z.string().min(1)).optional(),
  reason: z.string().optional(),
  /** Read by the fake arbiter: ask the user, decide alone, or waive the findings. */
  arbiter: z.enum(['ask', 'decide', 'waive']).optional(),
});
export type FakeReviewEscalation = z.infer<typeof FakeReviewEscalation>;

/** A clarifying question the fake planner asks before planning. */
export const FakeClarify = z.object({
  prompt: z.string().min(1),
  /** 2 to 4 option labels; the first is recommended. */
  options: z.array(z.string().min(1)).min(2).max(4),
});
export type FakeClarify = z.infer<typeof FakeClarify>;

/** What the fake demo agent does at the end of a fully done run (run demo PRD). */
const FakeDemoBase = z.object({
  /** `recorded` by default. */
  result: z
    .enum([
      'recorded',
      'app_not_started',
      'agent_failed',
      'timeout',
      'secret_in_video',
      'nothing_to_show',
    ])
    .optional(),
  /** Records a UI flow (a number: that many flows): `flow-1.webm` and the text the fake OCR "sees" in it (`flow-1.webm.ocr.txt`). */
  ui: z.union([z.boolean(), z.number().int().min(1).max(10)]).optional(),
  /** An API example (on by default). */
  api: z.boolean().optional(),
  /** A CLI example, a fake migration (on by default). */
  cli: z.boolean().optional(),
  mocked: z.array(z.string()).optional(),
  problems: z.array(z.string()).optional(),
  /** Modifies a tracked file and adds an untracked one, which the runner must revert. */
  editAppFile: z.boolean().optional(),
  /** `write`: writes `.gx/demo.md` (the default when the repo has none); `keep`: leaves it as it is. */
  demoFile: z.enum(['write', 'keep']).optional(),
  /** Takes this long before replying (stopped early at the cap), as a real agent would. */
  seconds: z.number().min(0).optional(),
});

export const FakeDemo = FakeDemoBase.extend({
  /** A sliced run: what changes for a slice's demo, by slice seq (`{"2": {"result": "timeout"}}`). */
  slices: z.record(z.string(), FakeDemoBase).optional(),
});
export type FakeDemo = z.infer<typeof FakeDemo>;

/** A slice the fake planner plans on a sliced run (stacked-slices PRD §7.3). */
export const FakeSlice = z.object({
  seq: z.number().int().min(1),
  title: z.string().optional(),
  summary: z.string().optional(),
  parent: z.number().int().min(1).nullable().optional(),
  /** How many tasks the slice has. */
  tasks: z.number().int().min(1).max(20),
  /** The repos its tasks go to in turn: full names or 0-based indexes of the run's repos (all of them by default). */
  repos: z.array(z.union([z.string().min(1), z.number().int().min(0)])).min(1).optional(),
  /** Its `must` test cases (one per task by default). */
  testCases: z.number().int().min(0).max(20).optional(),
  /** Why its tasks belong together and aren't merged with a sibling (the real planner's `reason`). */
  reason: z.string().optional(),
  /** The files each task expects to change, by task position in the slice (the reply's `files`). */
  files: z.array(z.array(z.string().min(1))).optional(),
});
export type FakeSlice = z.infer<typeof FakeSlice>;

/** How the fake planner's first reply on a sliced run breaks the slice rules, so it's sent back once. */
export const INVALID_SLICES = ['missing', 'unknownParent', 'cycle', 'emptySlice', 'siblingDependency'] as const;

export const FakeScenario = z.object({
  tasks: z.number().int().min(1).max(50).optional(),
  /** The fake planner chains the tasks (each depends on the one before) instead of fanning out from task 1. */
  chain: z.boolean().optional(),
  taskSeconds: z.number().min(0).default(1),
  escalate: z.union([FakeEscalation, z.array(FakeEscalation)]).optional(),
  /** Review step escalations the fake engine raises, in order, once the first repo's reviewers ran. */
  reviewEscalate: z
    .union([FakeReviewEscalation, z.array(FakeReviewEscalation)])
    .optional(),
  /** Shorthand: this task (1-based) escalates once, category `spec`. */
  escalateTask: z.number().int().min(1).optional(),
  /** The fake arbiter returns an invalid reply this many times (across calls), then valid ones. */
  arbiterInvalid: z.number().int().min(0).optional(),
  /** Questions the planner asks first (`true`: one default question). */
  clarify: z.union([z.boolean(), z.array(FakeClarify).min(1)]).optional(),
  /** `false`: the fake planner gives no test cases, even when the PRD has a test plan. */
  testCases: z.boolean().optional(),
  /** The fake live tester's final verdict per test case id (`TP-2`); `pass` for the others. */
  testVerdicts: z.record(z.string(), z.enum(['pass', 'fail', 'blocked'])).optional(),
  /** The setup needs this test secret: tests can't run unless the repo has it. */
  setup: z
    .object({
      missingSecret: z.string().optional(),
      /** The repo doesn't install: this install command fails with this output (setup ends `setup_failed`). */
      fail: z.object({ command: z.string().min(1), output: z.string() }).optional(),
    })
    .optional(),
  /** Older spelling of `setup.missingSecret`. */
  missingSecret: z.string().optional(),
  /** The fake setup reports these tests as already failing before the run; the fake engine's checks fail on them without failing tasks. */
  baselineFailingTests: z.array(z.string().min(1)).optional(),
  /** Every task's first check fails and goes through one fix round before it passes. */
  fixRound: z.boolean().optional(),
  /** The fake engine fails this task (by its number) after its first activity line. */
  failTask: z.number().int().min(1).optional(),
  /** With `failTask`: only its first N attempts fail, then it passes (default: every attempt). */
  failTaskAttempts: z.number().int().min(1).optional(),
  /**
   * The sandbox of this job (and slice, when `sliceSeq` is given) exits `times` times, once per
   * generation (R5): after the first task it merges, once the checkpoint holding it was saved, so
   * the replacement doesn't redo that task.
   */
  crashSandbox: z
    .object({
      job: z.enum(['main', 'slice', 'demo']),
      sliceSeq: z.number().int().min(1).optional(),
      times: z.number().int().min(1),
    })
    .optional(),
  /** This task (1-based) waits `ms` of wall time before it merges. */
  slowTask: z
    .object({ seq: z.number().int().min(1), ms: z.number().int().min(0) })
    .optional(),
  /**
   * A step waits `ms` of wall time first, in every generation, so a test can stop the sandbox in
   * it: the fake setup agent (`setup`) or planner (`planning`) of the main sandbox, or a slice
   * sandbox between its saved bundles (`slice_ready`) and its `slice_finished` (`slice_finish`).
   */
  slowPhase: z
    .object({
      phase: z.enum(['setup', 'planning', 'slice_finish']),
      ms: z.number().int().min(0),
    })
    .optional(),
  /** One progress message over 300 chars is emitted (the runner must shorten it, R10). */
  badEvent: z.boolean().optional(),
  /** The fake engine's checks fail this many rounds for every task, each followed by a fix round, then pass. */
  failChecks: z.number().int().min(0).optional(),
  /** Task 1 also commits these files (path → content), as a careless agent would. */
  addFiles: z.record(z.string(), z.string()).optional(),
  /**
   * When this task (a child slice's, by its number) merges, slice `parent`'s branch gets one more
   * commit adding the same file with other content, as if the parent changed after the child
   * started: the child merges it with the conflict resolver when it passes (G4).
   */
  parentChanged: z
    .object({ task: z.number().int().min(1), parent: z.number().int().min(1) })
    .optional(),
  /** `unresolvable`: the fake conflict resolver can't resolve a conflict with the latest base. */
  baseConflict: z.enum(['unresolvable']).optional(),
  /** The fake demo agent's script. Without it the demo agent finds nothing to show. */
  demo: FakeDemo.optional(),
  /**
   * The first `n` demo sandboxes of the run fail (R20): a demo sandbox whose generation (its
   * attempt) is at most `n` ends `agent_failed` with "fake demo failure".
   */
  demoFails: z.number().int().min(0).optional(),
  /**
   * The slices the fake planner plans on a sliced run (instead of `tasks`); without them a sliced
   * run gets one slice holding every task.
   */
  slices: z.array(FakeSlice).min(1).optional(),
  /** The fake planner's first reply on a sliced run breaks this slice rule; the retry is valid. */
  invalidSlicesFirst: z.enum(INVALID_SLICES).optional(),
});
export type FakeScenario = z.infer<typeof FakeScenario>;

/** The PRD's scenario, or null without one. An invalid one is ignored with a warning. */
export function parseScenario(prd: string): FakeScenario | null {
  const match = SCENARIO_RE.exec(prd);
  if (!match) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(match[1]!);
  } catch (err) {
    log.warn('the gx-fake comment isn’t valid JSON, ignoring it', {
      error: String(err),
    });
    return null;
  }
  const parsed = FakeScenario.safeParse(raw);
  if (!parsed.success) {
    log.warn('the gx-fake comment isn’t a valid scenario, ignoring it', {
      issues: parsed.error.issues,
    });
    return null;
  }
  return parsed.data;
}

/** The scenario's escalations as a list. */
export function scenarioEscalations(s: FakeScenario | null): FakeEscalation[] {
  const list = !s?.escalate
    ? []
    : Array.isArray(s.escalate)
      ? s.escalate
      : [s.escalate];
  if (s?.escalateTask && !list.some((e) => e.task === s.escalateTask))
    return [...list, { task: s.escalateTask, category: 'spec' }];
  return list;
}

/** The finding's test case id: the finding without its `plan-` prefix (`plan-TP-1` → `TP-1`). */
export function findingCase(finding: string): string {
  return finding.startsWith('plan-') ? finding.slice('plan-'.length) : finding;
}

/** The scenario's review step escalations as a list, each with its cases. */
export function scenarioReviewEscalations(
  s: FakeScenario | null,
): (FakeReviewEscalation & { cases: string[] })[] {
  const raw = s?.reviewEscalate;
  const list = !raw ? [] : Array.isArray(raw) ? raw : [raw];
  return list.map((e) => ({
    ...e,
    cases: e.cases ?? e.findings.map(findingCase),
  }));
}

/** The test secret the scenario's setup needs, or null. */
export function scenarioMissingSecret(s: FakeScenario | null): string | null {
  return s?.setup?.missingSecret ?? s?.missingSecret ?? null;
}

/** The scenario's clarifying questions as a list. */
export function scenarioClarify(s: FakeScenario | null): FakeClarify[] {
  if (!s?.clarify) return [];
  if (s.clarify === true) {
    return [
      {
        prompt: 'Which part of the PRD should come first?',
        options: ['Follow the PRD’s order', 'Start with the riskiest part'],
      },
    ];
  }
  return s.clarify;
}

/** The wait `slowPhase` puts before the step `phase`, in ms (0: none). */
export function scenarioPhaseDelay(
  s: FakeScenario | null | undefined,
  phase: 'setup' | 'planning' | 'slice_finish',
): number {
  return s?.slowPhase?.phase === phase ? s.slowPhase.ms : 0;
}

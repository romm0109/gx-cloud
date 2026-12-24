import type { ChildProcess } from 'node:child_process';
import type {
  DecisionAction,
  DemoManifest,
  Evidence,
  PlanChange,
  PlannedSlice,
  PlannedTask,
  QuestionOption,
  SetupSpec,
} from '@graph-execution-cloud/contracts';

/** The runner's agents: setup, planning, the arbiter, the conflict resolver and the demo agent. `fake-*.ts` are deterministic versions. */

export interface DraftQuestion {
  kind: 'clarify' | 'escalation' | 'approval' | 'follow_up';
  prompt: string;
  reason: string;
  evidence: Evidence[] | null;
  options: QuestionOption[];
  recommendationReason: string;
}

/** What went wrong with the commands a first `detect` gave, so the second try can fix them. */
export interface SetupFailure {
  spec: SetupSpec;
  command: string;
  output: string;
}

export interface SetupAgent {
  /** `failed`: the earlier answer's install or build failed; correct the commands. */
  detect(repoDir: string, failed?: SetupFailure): Promise<SetupSpec>;
  /** Tests a scripted (fake) agent reports as already failing, without running them. */
  scriptedBaseline?(): string[];
  /** An install a scripted (fake) agent reports as failing, with its command and output, without running it. */
  scriptedFailure?(): { command: string; output: string } | null;
}

/**
 * A case of the run's test plan (PRD 7.4), from the PRD's Test plan: one per scenario, maybe split
 * per repo. The engine writes them into graph-execution's `test-plan.json` files.
 */
export interface PlannedTestCase {
  /** Matches `[A-Za-z0-9_-]+`, unique in the run. */
  id: string;
  title: string;
  steps: string[];
  expected: string;
  /** The repo the case checks, or null for a joint case that checks several repos together. */
  runRepoId: string | null;
  /** The slice (`seq`) whose behaviour the case checks, on sliced runs (stacked-slices PRD §7.3). */
  slice?: number;
}

/**
 * `slices`: the plan's slices, when the planner was asked to slice (at least one). Without slicing
 * the result has no slices and the plan phase wraps every task in one slice.
 */
export type PlanResult =
  | {
      kind: 'tasks';
      tasks: PlannedTask[];
      testCases?: PlannedTestCase[];
      slices?: PlannedSlice[];
    }
  | { kind: 'questions'; questions: DraftQuestion[] };

export interface Planner {
  plan(input: {
    prd: string;
    repos: { runRepoId: string; fullName: string; dir: string }[];
    feedback?: string;
    answers?: { prompt: string; answer: string }[];
    /** The run's `slicePrs`: group the tasks into slices (stacked PRs). */
    slicing: boolean;
    /** The run's `prSize`: which slice-sizing rules the planner follows when slicing. */
    prSize: 'bigger' | 'smaller';
  }): Promise<PlanResult>;
}

export type Autonomy = 'ask' | 'decide';

/** What the arbiter gets about an escalation (reason and evidence already redacted). */
export interface EscalationInput {
  escalationId: string;
  engineTaskId: string;
  category: 'plan' | 'spec' | 'code';
  reason: string;
  /** What the engine asked, each with its suggested answers; absent when it asked nothing. */
  engineQuestions?: string[];
  evidence: Evidence[];
  /** The review findings behind it (`plan-T1`, …); empty when the engine gave none. */
  findings: string[];
  /** The test plan cases it is about (`T1`, …); empty when the engine gave none. */
  cases: string[];
  /** Only for node `@review`: 1 for the run's first `@review` escalation, 2 from the second on. */
  reviewEscalation?: 1 | 2;
  /**
   * A review step's escalation asked with the arbiter's own question: its options, whose ids name
   * the step's actions (`review-options.ts`), so the answer is read against them after a resume too.
   */
  stepQuestionOptions?: QuestionOption[];
  autonomy: Autonomy;
  prd: string;
  task: { engineTaskId: string; title: string; spec: string; state: string };
  /** Every task of the run, in plan order. */
  tasks: {
    engineTaskId: string;
    title: string;
    state: string;
    dependsOn: string[];
  }[];
}

export interface ArbiterQuestion {
  prompt: string;
  reason: string;
  evidence?: Evidence[];
  /** 2 to 4 options, exactly one recommended. */
  options: QuestionOption[];
  recommendationReason: string;
}

export type ArbiterVerdict =
  | {
      kind: 'decide';
      /**
       * `drop_tasks` only when the arbiter decides (PRD 7.8). `waive_cases` only on a review
       * step's escalation with findings: they stay as they work now.
       */
      action: 'continue_as_planned' | 'adjust_plan' | 'drop_tasks' | 'waive_cases';
      summary: string;
      reasoning: string;
      guidance?: string;
      planChanges: PlanChange[];
    }
  | { kind: 'ask'; question: ArbiterQuestion };

/** The arbiter's best assumption for a question it answers itself (`decide` autonomy). */
export interface Assumption {
  /** One of the question's option ids. */
  optionId: string;
  summary: string;
  reasoning: string;
}

export interface ArbiterAnswerDecision {
  action: DecisionAction;
  summary: string;
  reasoning: string;
  guidance?: string;
  planChanges: PlanChange[];
}

/**
 * Reviews escalations (PRD 6.6, 7.8): decides alone when the run's autonomy allows it, or
 * writes a question; then turns the user's answer into a decision. It must follow the autonomy
 * rules itself; `phases/escalations.ts` checks them again.
 */
export interface Arbiter {
  review(input: EscalationInput): Promise<ArbiterVerdict>;
  resolveAnswer(
    input: EscalationInput,
    answer: { optionId?: string; text?: string },
  ): Promise<ArbiterAnswerDecision>;
  /** Answers a planning question with its best assumption instead of asking the user. */
  assume(question: DraftQuestion): Promise<Assumption>;
}

/**
 * Resolves the conflicts left by merging the latest base into the run's branch (PRD 6.7),
 * then commits the merge. Throws when it can't.
 */
export interface ConflictResolver {
  resolve(input: {
    repoDir: string;
    prd: string;
    conflictedFiles: string[];
  }): Promise<void>;
}

export interface Agents {
  setup: SetupAgent;
  planner: Planner;
  arbiter: Arbiter;
  conflictResolver: ConflictResolver;
  demoAgent: DemoAgent;
}

/** Where the demo agent keeps its notes on starting the repo's app: the one file it may change. */
export const DEMO_FILE = '.gx/demo.md';

/** Starts a process the demo step tracks: detached (its own process group), killed with SIGKILL at the cap. */
export type TrackedSpawn = (
  command: string,
  args: string[],
  opts?: { cwd?: string; env?: NodeJS.ProcessEnv },
) => ChildProcess;

/** What the demo agent gets (run demo PRD, "The demo agent"). */
export interface DemoInput {
  prd: string;
  /** Every task of the feature, in plan order (a continuation's too); a slice's demo: the slice's own. */
  tasks: { seq: number; title: string; summary: string }[];
  /** A slice's demo on a sliced run (stacked-slices PRD §7.5): the slice it shows. */
  slice?: { seq: number; title: string; summary: string };
  repos: {
    runRepoId: string;
    fullName: string;
    dir: string;
    /** `git diff --numstat <finalBaseSha>..HEAD`. */
    changedFiles: { path: string; added: number; deleted: number }[];
    /** The repo's setup, null when it has none. */
    setup: SetupSpec | null;
    /** The repo's test secrets (name → value), for the app's env and the test user's login. Never written down. */
    secrets: Record<string, string>;
    /** The repo's extra allowed hosts: the only outside hosts the app may really call during the demo. */
    allowedHosts: string[];
  }[];
}

export type DemoAgentErrorReason =
  'app_not_started' | 'agent_failed' | 'nothing_to_show';

/** The demo agent couldn't record a demo, and why. `detail` is in words and scrubbed by the step. */
export class DemoAgentError extends Error {
  constructor(
    public readonly reason: DemoAgentErrorReason,
    public readonly detail: string,
  ) {
    super(`${reason}: ${detail}`);
    this.name = 'DemoAgentError';
  }
}

/**
 * Starts the app(s) and records what was built (run demo PRD). It may write `.gx/demo.md` in
 * each repo and anything in `workDir`; the runner reverts every other change in the repos.
 * Every process it starts goes through `spawn`, so the step's cap can kill it.
 */
export interface DemoAgent {
  record(
    input: DemoInput,
    opts: {
      workDir: string;
      signal: AbortSignal;
      spawn: TrackedSpawn;
      /** The step's cap in ms (its budget). The agent's own limit is never shorter. */
      timeoutMs: number;
    },
  ): Promise<DemoManifest>;
}

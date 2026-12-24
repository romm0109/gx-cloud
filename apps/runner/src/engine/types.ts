import type {
  EngineGraph,
  Evidence,
  FinishedSliceRepo,
  RetryVerdict,
  ReviewerResult,
  RunnerEvent,
  BaselineFailure,
  SetupSpec,
  SliceState,
  TaskState,
  TestVerdict,
} from '@graph-execution-cloud/contracts';
import type { FakeScenario } from '../agents/scenario.js';

/** The engine that runs a run's tasks: `fake-engine.ts` (ENGINE=fake) or `real-engine.ts`. */

export interface EngineTaskSpec {
  engineTaskId: string;
  runRepoId: string;
  repoDir: string;
  title: string;
  spec: string;
  dependsOn: string[];
  /** The task's 1-based number in the run's plan (the fake scenario's task number); its position by default. */
  num?: number;
}

/** A test case for the engine's `test-plan.json` (PRD 7.4). */
export interface EngineTestCase {
  id: string;
  title: string;
  steps: string[];
  expected: string;
  /** The repo it checks, or null for a joint case (several repos together). */
  repoDir: string | null;
  /** The slice it belongs to, on a sliced run (stacked-slices PRD §7.5). */
  slice?: number;
}

/** The live tester's final verdict on a case (PRD §7.4). */
export interface EngineCaseResult {
  id: string;
  title: string;
  /** As in `EngineTestCase`: null for a joint case. */
  repoDir: string | null;
  verdict: TestVerdict;
  note?: string;
}

/**
 * Checks a multi-repo run's joint test cases once every repo's engine run ended and its work is on
 * the repo's branch (PRD §7.4): the engine runs each repo on its own, so no engine run reaches the
 * joint plan. It never throws: a case it couldn't check is `blocked` with a note.
 */
export interface JointTester {
  test(input: {
    /** The folder the cases' steps run from: every repo is checked out at `repos/<name>/` under it. */
    jointDir: string;
    repos: { name: string; dir: string }[];
    cases: EngineTestCase[];
    /** The PRD (or the contract), for context. */
    spec: string;
    /** The repos' setup environments (test secrets included), set for the tester's commands. */
    env: Record<string, string>;
    signal: AbortSignal;
  }): Promise<EngineCaseResult[]>;
}

/**
 * Fixes the code after the joint tester's failing cases (a fix round, R9): it edits the repos'
 * checkouts under `jointDir/repos/<name>/` and commits there. It throws when it can't run.
 */
export interface JointFixer {
  fix(input: {
    jointDir: string;
    repos: { name: string; dir: string }[];
    /** The failing cases with the tester's evidence (`note`). */
    failures: EngineCaseResult[];
    spec: string;
    env: Record<string, string>;
    signal: AbortSignal;
  }): Promise<void>;
}

export interface TranscriptLine {
  kind: 'agent' | 'tool' | 'shell';
  text: string;
  added?: number;
  /** Which agent step wrote it, e.g. `Coder`, `Checks round 1`. */
  source?: string;
}

/**
 * What the runner knows about a slice of a sliced run (stacked-slices PRD §7.5), saved with each
 * checkpoint: its state, why it failed or was skipped, its branch head per repo once it ended, and
 * the verdicts of its own engine run's test cases (by run repo id, null for a joint case).
 */
export interface SliceRecord {
  state: SliceState;
  reason?: string;
  /** run repo id → the slice branch's head commit when the slice ended. */
  heads?: Record<string, string>;
  results?: (Omit<EngineCaseResult, 'repoDir'> & { runRepoId: string | null })[];
  /** Repos where an open `must` failure kept the slice from being done (run repo id → why). */
  notDoneRepos?: Record<string, string>;
  /**
   * A `passed` slice's branches were finished, bundled and sent (`slice_ready`, run-retry PRD
   * §7.8) in this run: the wrap-up leaves them as they are.
   */
  ready?: boolean;
}

export type EngineEvent =
  | {
      type: 'task_state';
      engineTaskId: string;
      state: TaskState;
      summary?: string;
      /** A restart's new attempt number (the server's `tasks.attempt`); absent for the same attempt. */
      attempt?: number;
    }
  | {
      type: 'task_activity';
      engineTaskId: string;
      activity: string | null;
      /** The task's current step, set when the step changes. */
      step?: string;
    }
  /** Why a task failed and whether a retry may help (run-retry PRD §7.3); the latest one counts. */
  | {
      type: 'task_failure';
      engineTaskId: string;
      cause: string;
      verdict: RetryVerdict | null;
    }
  | {
      type: 'task_diff';
      engineTaskId: string;
      linesAdded: number;
      linesDeleted: number;
      files: { path: string; added: number; deleted: number }[];
    }
  | { type: 'transcript_line'; engineTaskId: string; line: TranscriptLine }
  | {
      type: 'escalation';
      escalationId: string;
      engineTaskId: string;
      category: 'plan' | 'spec' | 'code';
      /** Who raised it: a task's agent, its validation, or a review step (`@tester`, `@review`). */
      source: 'agent' | 'validation' | 'tester' | 'review';
      /** The review findings behind it (`plan-T1`, …); empty when the engine gave none. */
      findings: string[];
      /** The test plan cases it is about (`T1`, …); empty when the engine gave none. */
      cases: string[];
      /** Only for node `@review`: 1 for the run's first `@review` escalation, 2 from the second on. */
      reviewEscalation?: 1 | 2;
      reason: string;
      /**
       * What the engine asked, each with its suggested answers (`Which one wins? (spec / code)`):
       * for the arbiter to weigh, not text for the user's question.
       */
      engineQuestions?: string[];
      evidence: Evidence[];
    }
  /** The engine's own graph of one repo's run (`GraphData`), passed on as it is; replaces the last one. */
  | {
      type: 'engine_graph';
      runRepoId: string;
      graph: EngineGraph;
      /** The slice whose engine run it is, on sliced runs (set by the slice scheduler). */
      sliceSeq?: number;
    }
  /** Each reviewer's last report of one repo's engine run; replaces the last ones. */
  | {
      type: 'review_results';
      runRepoId: string;
      reviewers: ReviewerResult[];
      sliceSeq?: number;
    }
  | { type: 'idle' }
  /** A sliced run's slice changed state (sent by the slice scheduler, never by an engine). */
  | { type: 'slice_state'; sliceSeq: number; record: SliceRecord }
  /** A passed slice's branches are bundled (sent by the slice scheduler before its `passed`). */
  | { type: 'slice_ready'; sliceSeq: number; repos: FinishedSliceRepo[] }
  /**
   * The engine gave up waiting for the AI provider (`AiWait`, sent by `RestartingEngine` instead of
   * `finished`): nothing runs again, and the server ends the run.
   */
  | { type: 'ai_unavailable' }
  /**
   * A run metric to send to the server as it is (`docs/prd/eval-metrics.md`): an engine agent's
   * usage or a task merge. The slice scheduler adds the slice's `sliceSeq`.
   */
  | { type: 'metric'; event: MetricEvent }
  | {
      type: 'finished';
      notDone: string[];
      /** The test plan's final verdicts; absent without a test plan. */
      testPlan?: EngineCaseResult[];
      /** Repos whose result isn't done although their tasks are: an open `must` failure (PRD §7.4). */
      notDoneRepos?: { repoDir: string; reason: string }[];
    };

/** The runner events that carry run metrics. */
export type MetricEvent = Extract<
  RunnerEvent,
  { type: 'agent_usage' | 'merge_recorded' }
>;

export type Resolution =
  /** `waive`: review findings (`plan-T1`, …) whose cases end with the verdict `waived`. */
  | { kind: 'continue'; guidance: string; waive?: string[] }
  | {
      kind: 'change';
      planChanges: {
        op: 'add' | 'edit' | 'remove';
        task: Partial<EngineTaskSpec> & { engineTaskId: string };
      }[];
    }
  | { kind: 'drop'; engineTaskIds: string[] }
  /** Ends the review: the engine's `abort`. */
  | { kind: 'stop' };

export interface EngineHandle {
  events: AsyncIterable<EngineEvent>;
  resolve(escalationId: string, r: Resolution): Promise<void>;
  hardStop(): Promise<void>;
  snapshotDir(): string;
}

export interface EngineAdapter {
  start(opts: {
    tasks: EngineTaskSpec[];
    concurrency: number;
    /**
     * Each repo's own agents at once (by repo dir), set by a sliced run's scheduler, which splits
     * them across every live engine run; without it `concurrency` is split across the repos.
     */
    concurrencyByRepo?: Map<string, number>;
    workdir: string;
    resume: boolean;
    /**
     * Tasks already merged (they're skipped and count as done for their dependents): after a
     * recovery (`resume`), or by the run a continuation continues. The rest start from the beginning.
     */
    doneTasks?: string[];
    /** Tasks dropped already (removed from the engine before): never run. */
    droppedTasks?: string[];
    scenario: FakeScenario | null;
    /** The PRD (the real engine's spec). */
    prd?: string;
    /** The test plan; without cases the engine writes no `test-plan.json`. */
    testCases?: EngineTestCase[];
    /** What the repos share, for a run with several repos (defaults to the PRD). */
    contract?: string;
    /** The model the engine's agents use. */
    model?: string;
    /** Each repo's reviewers file (by repo dir), handed to the engine on its first start. */
    reviewers?: Map<string, unknown>;
    /** Each repo's setup (by repo dir), for the engine's config; a missing repo has none. */
    setups?: Map<
      string,
      {
        spec: SetupSpec;
        baselineFailures: BaselineFailure[];
        env?: Record<string, string>;
      }
    >;
  }): Promise<EngineHandle>;
}

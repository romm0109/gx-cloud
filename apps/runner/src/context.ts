import type {
  CheckpointPhase,
  FinishReason,
  FinishedSliceRepo,
  PlannedSlice,
  PlannedTask,
  RunnerConfig,
  BaselineFailure,
  SetupSpec,
  TaskState,
  TestPlanResult,
} from '@graph-execution-cloud/contracts';
import type { FakeScenario } from './agents/scenario.js';
import type {
  Agents,
  DraftQuestion,
  EscalationInput,
  PlannedTestCase,
} from './agents/types.js';
import type { RunnerApi } from './api.js';
import type { AiWait } from './engine/ai-wait.js';
import type { EngineHandle, SliceRecord } from './engine/types.js';
import type { RunnerEnv } from './env.js';
import type { RelayHandle } from './relay/tunnel.js';
import type { Toolchain } from './toolchain/index.js';
import type { MainSteps } from './phases/main-slices.js';

/** A question the runner asked and still waits on, with the id the server knows it by. */
export interface PendingAsk {
  questionId: string;
  draft: DraftQuestion;
}

/**
 * Where planning stands while it waits on the user. Saved with a pause checkpoint, so a sandbox
 * started again from it (a cold pause, R4) asks the same questions again, with the same ids,
 * instead of planning over and asking new ones.
 */
export interface PlanningState {
  /** The clarify answers so far, for the planner. */
  answers: { prompt: string; answer: string }[];
  /** The user's feedback on the last list, for the next plan. */
  feedback?: string;
  /** Task lists planned so far (1 for the first list). */
  round: number;
  /** Rounds of clarifying questions so far. */
  clarifyRounds: number;
  /** The questions asked and not answered yet: the planner's (`clarify`) or the list's approval. */
  pending?: { kind: 'clarify' | 'approval'; asks: PendingAsk[] };
}

/** Everything the phases and command handlers share. */
export interface RunnerContext {
  env: RunnerEnv;
  config: RunnerConfig;
  api: RunnerApi;
  workdir: string;
  /** Every test secret value of every repo, for `redact`. */
  secrets: string[];
  scenario: FakeScenario | null;
  agents: Agents;
  /**
   * The image's version manager, which picks each repo's Node, Python, Java and Ruby versions
   * (`prepareToolchain`). Unset where there is none (tests, a local run): commands use what's on PATH.
   */
  toolchain?: Toolchain | null;
  /** Set when the work folder was restored from a checkpoint after a recovery. */
  restored?: { phase: CheckpointPhase };
  /** The running engine (set by the run phase), for the stop commands. */
  engine?: EngineHandle;
  /** The login relay's tunnel (R6), in the main sandbox of a Claude subscription run once signed in. */
  relay?: RelayHandle;
  /** A Codex subscription run's main sandbox: the step the server sent (`build_slice`, `record_demo`). */
  mainSteps?: MainSteps;
  /** The sandbox's one wait for the AI provider (`aiWaitOf`): parallel slices join the same outage. */
  aiWait?: AiWait;
  state: {
    /** The phase the runner is in, saved with each checkpoint. */
    phase?: CheckpointPhase;
    /** The run's tasks in plan order, with the engine's last summary of each (for the demo agent). */
    tasks: Map<
      string,
      PlannedTask & {
        state: TaskState;
        summary?: string | null;
        /** The attempt it is on (from 1): a task that ends not done restarts, up to 3 in all (R9). */
        attempt?: number;
      }
    >;
    notDone: string[];
    /** The planner's test cases (PRD 7.4), for the engine's `test-plan.json` files; none when the PRD has no test plan. */
    testCases?: PlannedTestCase[];
    /** The planner's slices on a sliced run (stacked-slices PRD §7.3); unset on unsliced runs. */
    slices?: PlannedSlice[];
    /** Each slice's state, branch heads and verdicts so far (by seq), on a sliced run. */
    sliceStates?: Record<string, SliceRecord>;
    /** The live tester's final verdicts on them, once the engine finished (for `finished`). */
    testPlan?: TestPlanResult;
    /** Repos whose result isn't done although their tasks are (an open `must` failure), with why. */
    notDoneRepos?: { runRepoId: string; reason: string }[];
    /** Each repo's setup and the checks its tasks use, by `runRepoId` (set by the setup phase). */
    setups: Map<
      string,
      {
        spec: SetupSpec;
        baselineFailures: BaselineFailure[];
        source?: 'repo_file' | 'saved' | 'agent';
      }
    >;
    /** The planning phase's progress while it asks the user (kept for the checkpoint). */
    planning?: PlanningState;
    /** Escalations waiting on the user, by question id (kept for the checkpoint). */
    escalationQuestions: Map<string, EscalationInput>;
    /** A stop or cancel came: the wrap-up skips the final review. */
    stopped?: boolean;
    /** Why the run stopped early (a `hard_stop` command's reason at the compute limit or a cancel). */
    stopReason?: FinishReason;
    /** The engine reported that nothing runs and everything left is blocked (cleared by any task change). */
    engineIdle?: boolean;
    /** A slice job's `slice_ready` results, by slice seq, for its `slice_finished`. */
    sliceReady?: Record<string, FinishedSliceRepo[]>;
    /** The job is over: the remaining phases are skipped and the runner exits. */
    jobDone?: boolean;
    /** The server's clock minus ours (`now` of the last long poll minus `Date.now()`), in ms. */
    serverOffsetMs?: number;
    /** When the server says the AI provider's usage limit resets (the config's, then each long poll's). */
    aiResetsAt?: Date;
    /** The engine gave up waiting for the AI provider (`ai_unavailable`): the server ends the run. */
    aiUnavailable?: boolean;
  };
}

/** Every repo's test secret values. */
export function secretValues(config: RunnerConfig): string[] {
  return [...new Set(config.repos.flatMap((r) => Object.values(r.secrets)))];
}

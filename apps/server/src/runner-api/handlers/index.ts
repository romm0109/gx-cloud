import type { RunnerEvent } from '@graph-execution-cloud/contracts';
import type { Tx } from '@graph-execution-cloud/db';
import type { Deps } from '../../deps.js';
import type { RunRow, SandboxRow } from '../../modules/sandboxes/service.js';
import { agentUsage } from './agent-usage.js';
import { aiLimit } from './ai-limit.js';
import { aiUnavailable } from './ai-unavailable.js';
import { aiResumed, aiWaiting } from './ai-waiting.js';
import { checkpointSaved } from './checkpoint-saved.js';
import { cloneDone } from './clone-done.js';
import { decisionMade } from './decision-made.js';
import { engineGraph } from './engine-graph.js';
import { error } from './error.js';
import { escalationOpened } from './escalation-opened.js';
import { escalationResolved } from './escalation-resolved.js';
import { demoFinished } from './demo-finished.js';
import { finished } from './finished.js';
import { idle } from './idle.js';
import { jobFinished } from './job-finished.js';
import { mergeRecorded } from './merge-recorded.js';
import { phase } from './phase.js';
import { progress } from './progress.js';
import { questionOpened } from './question-opened.js';
import { reviewResults } from './review-results.js';
import { setupResult } from './setup-result.js';
import { signInUrl } from './sign-in-url.js';
import { signedIn } from './signed-in.js';
import { sliceFinished } from './slice-finished.js';
import { sliceReady } from './slice-ready.js';
import { sliceState } from './slice-state.js';
import { taskActivity } from './task-activity.js';
import { taskDiff } from './task-diff.js';
import { taskFailure } from './task-failure.js';
import { taskState } from './task-state.js';
import { taskTranscript } from './task-transcript.js';
import { tasksPlanned } from './tasks-planned.js';

/** What every event handler gets: the batch's transaction and the run and sandbox it came from. */
export interface EventContext {
  tx: Tx;
  deps: Deps;
  run: RunRow;
  sandbox: SandboxRow;
}

export type EventHandler<T extends RunnerEvent['type']> = (
  ctx: EventContext,
  event: Extract<RunnerEvent, { type: T }>,
) => Promise<void>;

/**
 * The handler of each runner event type. An event without one is logged at `debug` and
 * skipped. Later features add one file per event under `handlers/` and one line here.
 */
export const EVENT_HANDLERS: { [K in RunnerEvent['type']]?: EventHandler<K> } =
  {
    phase,
    progress,
    sign_in_url: signInUrl,
    signed_in: signedIn,
    clone_done: cloneDone,
    setup_result: setupResult,
    tasks_planned: tasksPlanned,
    question_opened: questionOpened,
    escalation_opened: escalationOpened,
    decision_made: decisionMade,
    escalation_resolved: escalationResolved,
    slice_state: sliceState,
    slice_ready: sliceReady,
    slice_finished: sliceFinished,
    job_finished: jobFinished,
    task_state: taskState,
    engine_graph: engineGraph,
    review_results: reviewResults,
    task_activity: taskActivity,
    task_diff: taskDiff,
    task_failure: taskFailure,
    task_transcript: taskTranscript,
    idle,
    checkpoint_saved: checkpointSaved,
    finished,
    demo_finished: demoFinished,
    ai_limit: aiLimit,
    ai_waiting: aiWaiting,
    ai_resumed: aiResumed,
    ai_unavailable: aiUnavailable,
    agent_usage: agentUsage,
    merge_recorded: mergeRecorded,
    error,
  };

/** Applies one event through `EVENT_HANDLERS`. */
export async function applyEvent(
  ctx: EventContext,
  event: RunnerEvent,
): Promise<void> {
  const handler = EVENT_HANDLERS[event.type] as
    EventHandler<typeof event.type> | undefined;
  if (!handler) {
    ctx.deps.logger.debug(
      { runId: ctx.run.id, type: event.type },
      'runner event without a handler, skipped',
    );
    return;
  }
  await handler(ctx, event as never);
}

import type { PlannedSlice, PlannedTask } from '@graph-execution-cloud/contracts';
import type { PlanResult, PlannedTestCase } from '../agents/types.js';
import { uuidv7 } from 'uuidv7';
import type { DraftQuestion } from '../agents/types.js';
import { resumePhase, savePeriodicCheckpoint } from '../checkpoint.js';
import type { PendingAsk, RunnerContext } from '../context.js';
import { log } from '../log.js';
import { answerText, askAndWait } from '../questions.js';
import { repoDir } from '../repos.js';
import { progress } from '../progress.js';

/**
 * Breaks the PRD into tasks with the planner and reports them (PRD 6.4, 7.7). Restored from a
 * checkpoint, it plans again only when the checkpoint was saved before the tasks were planned.
 * A checkpoint is saved once the tasks are planned (and approved).
 *
 * - Clarifying questions from the planner are asked first (`clarify`); when the arbiter decides the
 *   arbiter answers each with its best assumption and records it as a decision.
 * - With task approval on, the list is shown for approval (`approval`); feedback plans again
 *   and replaces the list (`tasks_planned` with `replaces: true`), then asks again.
 *
 * The server moves the run to `running` (when the list is saved without approval, or when
 * it's approved), so this phase doesn't report it.
 */

/** Rounds of clarifying questions before the planner must give tasks. */
export const MAX_CLARIFY_ROUNDS = 3;

export const APPROVAL_OPTIONS = {
  approve: 'approve',
  feedback: 'feedback',
} as const;

/** The approval question for a task list. `round` is 1 for the first list, 2 after feedback, … */
export function approvalQuestion(
  tasks: PlannedTask[],
  round: number,
): DraftQuestion {
  const n = tasks.length;
  return {
    kind: 'approval',
    prompt:
      round > 1
        ? `Approve the new list of ${n} task${n === 1 ? '' : 's'}?`
        : `Approve the ${n} planned task${n === 1 ? '' : 's'}?`,
    reason:
      round > 1
        ? `The planner revised the tasks after your feedback (revision ${round - 1}). Nothing runs until you approve.`
        : 'You asked to approve the tasks before any work starts.',
    evidence: null,
    options: [
      {
        id: APPROVAL_OPTIONS.approve,
        label: 'Approve',
        detail: 'Start working on these tasks.',
        recommended: true,
      },
      {
        id: APPROVAL_OPTIONS.feedback,
        label: 'Send feedback',
        detail: 'Say what to change; the planner makes a new list.',
        recommended: false,
      },
    ],
    recommendationReason: 'The list follows the PRD.',
  };
}

export async function planPhase(ctx: RunnerContext): Promise<void> {
  // Cancelled before this sandbox took over: the restored tasks are all there is.
  if (ctx.config.cancelRequested) return;
  const resume = resumePhase(ctx);
  // A checkpoint in `running` holds the planned (and approved) tasks. One saved in `planning`
  // may hold a list still waiting on approval: that one is planned and asked about again, unless
  // it is a pause checkpoint (`state.planning`), which asks its questions again as they were.
  if (resume === 'running' || resume === 'opening_prs') return;
  const saved = resume ? ctx.state.planning : undefined;
  if (saved?.pending?.kind !== 'approval') {
    ctx.state.tasks.clear();
    delete ctx.state.testCases;
    delete ctx.state.slices;
  }
  ctx.state.phase = 'planning';
  ctx.state.planning = saved?.pending
    ? structuredClone(saved)
    : { answers: [], round: 0, clarifyRounds: 0 };
  await planTasks(ctx, Boolean(resume));
  delete ctx.state.planning;
  ctx.state.phase = 'running';
  await savePeriodicCheckpoint(ctx);
}

async function planTasks(ctx: RunnerContext, restored: boolean): Promise<void> {
  const st = ctx.state.planning!;
  const repos = ctx.config.repos.map((r) => ({
    runRepoId: r.runRepoId,
    fullName: r.fullName,
    dir: repoDir(ctx, r.fullName),
  }));

  for (;;) {
    // Started again from a pause checkpoint: the questions it waited on are asked again first.
    const pending = st.pending;
    if (pending?.kind === 'clarify') {
      log.info('asking the planner’s questions again after a restart', {
        count: pending.asks.length,
      });
      st.answers.push(...(await askClarify(ctx, pending.asks)));
      continue;
    }
    if (pending?.kind === 'approval') {
      log.info('asking for the approval again after a restart', { round: st.round });
      progress(ctx, 'Waiting for you to approve the tasks');
      if (await waitForApproval(ctx, pending.asks[0]!)) return;
      continue;
    }

    progress(
      ctx,
      st.round === 0 ? 'Planning the work' : 'Planning again with your feedback',
    );
    const result = await ctx.agents.planner.plan({
      prd: ctx.config.prd,
      repos,
      ...(st.answers.length > 0 ? { answers: [...st.answers] } : {}),
      ...(st.feedback ? { feedback: st.feedback } : {}),
      slicing: ctx.config.slicePrs,
      prSize: ctx.config.prSize,
    });

    if (result.kind === 'questions') {
      if (result.questions.length === 0)
        throw new Error('The planner returned neither tasks nor questions');
      if (++st.clarifyRounds > MAX_CLARIFY_ROUNDS)
        throw new Error(
          `The planner still had questions after ${MAX_CLARIFY_ROUNDS} rounds of answers`,
        );
      st.answers.push(...(await answerClarify(ctx, result.questions)));
      continue;
    }

    st.round++;
    const round = st.round;
    // A run without `slicePrs` is one slice holding every task; a sliced plan brings its own.
    const plan = ctx.config.slicePrs ? result : oneSlicePlan(ctx, result);
    const slices = plan.slices;
    if (!slices?.length) throw new Error('The plan has no slices.');
    ctx.state.tasks.clear();
    for (const task of plan.tasks)
      ctx.state.tasks.set(task.engineTaskId, { ...task, state: 'not_started' });
    ctx.state.testCases = plan.testCases ?? [];
    ctx.state.slices = slices;
    log.info('planned', {
      tasks: plan.tasks.length,
      testCases: ctx.state.testCases.length,
      round,
    });
    progress(
      ctx,
      `Planned ${plan.tasks.length} ${plan.tasks.length === 1 ? 'task' : 'tasks'}`,
    );
    // After a recovery the server may hold the list from before: this one replaces it.
    ctx.api.emit({
      type: 'tasks_planned',
      tasks: plan.tasks,
      replaces: round > 1 || restored,
      slices,
      // Kept by the server for the slice sandboxes (R4).
      ...(ctx.state.testCases?.length
        ? { testCases: ctx.state.testCases.map((c) => ({ ...c, steps: [...c.steps] })) }
        : {}),
    });
    await ctx.api.flush();
    if (!ctx.config.taskApproval) return;

    // An approval that expires is ended by the server (cancelled, `approval_expired`) and the
    // sandbox shut down: this waits only for the approval command or shutdown (R8).
    progress(ctx, 'Waiting for you to approve the tasks');
    const ask = { questionId: uuidv7(), draft: approvalQuestion(plan.tasks, round) };
    if (await waitForApproval(ctx, ask)) return;
  }
}

/**
 * Asks for the list's approval (kept in `state.planning.pending` meanwhile) and waits. Returns
 * true when the list is approved; false after feedback (`state.planning.feedback`), to plan again.
 */
async function waitForApproval(ctx: RunnerContext, ask: PendingAsk): Promise<boolean> {
  const st = ctx.state.planning!;
  const round = st.round;
  st.pending = { kind: 'approval', asks: [ask] };
  const [answer] = await askAndWait(ctx, [ask.draft], {}, [ask.questionId]);
  delete st.pending;
  const text = answer!.text?.trim();
  // The server never sends this (it ends the run); never start work on an expired approval.
  if (answer!.expired)
    throw new Error('The approval expired: the server ends the run');
  if (answer!.optionId === APPROVAL_OPTIONS.approve) {
    log.info('tasks approved', { round });
    return true;
  }
  if (!text) {
    // The server refuses feedback without text; treat an empty one as approval rather than loop.
    log.warn('approval feedback without text, treating it as approval', {
      round,
    });
    return true;
  }
  log.info('tasks sent back with feedback, planning again', { round });
  st.feedback = text;
  return false;
}

/**
 * The plan of a run without `slicePrs`: any slices the planner returned are dropped and every task
 * goes in one slice (the whole PRD), with `sliceSeq: 1` on every task and `slice: 1` on every case.
 * The slice's repos are the run repos that have a task, in the run's repo order.
 */
export function oneSlicePlan(
  ctx: Pick<RunnerContext, 'config'>,
  result: Extract<PlanResult, { kind: 'tasks' }>,
): { tasks: PlannedTask[]; testCases: PlannedTestCase[]; slices: PlannedSlice[] } {
  const used = new Set(result.tasks.map((t) => t.runRepoId));
  return {
    tasks: result.tasks.map((t) => ({ ...t, sliceSeq: 1 })),
    testCases: (result.testCases ?? []).map((c) => ({ ...c, steps: [...c.steps], slice: 1 })),
    slices: [
      {
        seq: 1,
        title: ctx.config.title,
        summary: 'Everything the PRD asks for.',
        parentSeq: null,
        prdExcerpt: ctx.config.prd,
        repos: ctx.config.repos.filter((r) => used.has(r.runRepoId)).map((r) => r.runRepoId),
      },
    ],
  };
}

/** Answers the planner's questions: the arbiter assumes when the arbiter decides, otherwise the user answers. */
async function answerClarify(
  ctx: RunnerContext,
  questions: DraftQuestion[],
): Promise<{ prompt: string; answer: string }[]> {
  const drafts = questions.map((q) => ({ ...q, kind: 'clarify' as const }));
  if (ctx.config.autonomy === 'decide') {
    const out: { prompt: string; answer: string }[] = [];
    for (const q of drafts) {
      const a = await ctx.agents.arbiter.assume(q);
      const answer = answerText(q, {
        questionId: '',
        optionId: a.optionId,
        text: null,
        expired: false,
      });
      ctx.api.emit({
        type: 'decision_made',
        decisionId: uuidv7(),
        decidedBy: 'arbiter',
        escalationId: null,
        questionId: null,
        action: 'assumption',
        summary: a.summary,
        reasoning: a.reasoning,
        guidance: null,
        planChanges: [],
      });
      out.push({ prompt: q.prompt, answer });
    }
    log.info('answered the planner’s questions with assumptions', {
      count: out.length,
    });
    return out;
  }
  return askClarify(
    ctx,
    drafts.map((draft) => ({ questionId: uuidv7(), draft })),
  );
}

/** Asks the user the planner's questions (kept in `state.planning.pending` meanwhile) and waits. */
async function askClarify(
  ctx: RunnerContext,
  asks: PendingAsk[],
): Promise<{ prompt: string; answer: string }[]> {
  const st = ctx.state.planning!;
  st.pending = { kind: 'clarify', asks };
  const got = await askAndWait(
    ctx,
    asks.map((a) => a.draft),
    {},
    asks.map((a) => a.questionId),
  );
  delete st.pending;
  log.info('the planner’s questions are answered', { count: got.length });
  return asks.map((a, i) => ({
    prompt: a.draft.prompt,
    answer: answerText(a.draft, got[i]!),
  }));
}

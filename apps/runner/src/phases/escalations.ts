import type {
  PlanChange,
  PlannedTask,
  QuestionOption,
  RunnerConfig,
  TaskState,
} from '@graph-execution-cloud/contracts';
import { redact } from '@graph-execution-cloud/shared';
import { uuidv7 } from 'uuidv7';
import { FAKE_OPTIONS, withDependents } from '../agents/fake-arbiter.js';
import {
  hasStepOptions,
  isReviewNode,
  isSecondReview,
  isWaivable,
  stepActionOf,
  stepOptionsProblem,
} from '../agents/review-options.js';
import type {
  Arbiter,
  ArbiterAnswerDecision,
  ArbiterQuestion,
  ArbiterVerdict,
  EscalationInput,
} from '../agents/types.js';
import { isOrderFix } from '../agents/order-fix.js';
import type { RunnerApi } from '../api.js';
import { secretValues } from '../context.js';
import type { EngineEvent, EngineHandle, Resolution } from '../engine/types.js';
import { log } from '../log.js';
import {
  redactEvidence,
  type AnswerRoute,
  type QuestionAnswer,
} from '../questions.js';

/**
 * Escalations (PRD 6.6, 7.8): the engine's `escalation` goes to the arbiter, which decides
 * (`decision_made`, then `engine.resolve`) or asks (`question_opened`, kind `escalation`).
 * The user's answer comes back through `onAnswer`: the arbiter turns it into a decision, the
 * engine applies it, and the runner reports `decision_made` and `escalation_resolved`.
 *
 * Each escalation is handled on its own task, so the other tasks keep running. An arbiter
 * reply that is invalid, or an error, is tried once more; after 2 failures the question is built
 * without AI (`noAiQuestion`) and goes to the user, even under `decide`.
 *
 * An expired question (24 h) applies its recommended option (`continue_as_planned` for the
 * no-AI question). No task is dropped by an unanswered question. The server records that decision.
 *
 * A waivable escalation (a review step with findings: `@tester`, `@review`, `@fixer` when the
 * engine gave findings) is asked with the arbiter's own question, written for the case: its
 * options name the concrete fix or consequence, and each option's id says which of the step's
 * actions it is (`review-options.ts`): one more fix pass with the option's guidance
 * (`continue_as_planned`), accept how it works now (`waive_cases`: the findings' cases end
 * `waived`) or, on `@review`, stop the review (`stop_review`: the engine's `stop`). Options that
 * don't fit the step count as an invalid reply. The answer's action comes from the chosen
 * option's id; the arbiter turns the answer into the fixer's guidance, and reads an answer in
 * the user's own words. On the second `@review` escalation the fix passes are spent
 * (graph-execution 2.0.8 refuses a `continue` without `waive`), so only accept or stop is offered
 * or applied. The recommended option is never an accept, and an expired question never waives.
 * Only when the arbiter failed, or decided beyond the run's autonomy, does the question have the
 * step's fixed options (`stepOptions`), answered here without the arbiter.
 */

/** How many times the arbiter is asked before the question is built without AI. */
export const ARBITER_ATTEMPTS = 2;
export const NO_AI_OPTIONS = {
  continue: 'continue_as_planned',
  drop: 'drop_task',
  /** A review step's question: leave the findings the fixer stopped on as they are. */
  leave: 'leave_findings',
  /** A waivable escalation: its cases stay as they work now, reported as waived. */
  waive: 'waive_cases',
  /** A `@review` escalation: the review ends (the engine's `stop`). */
  stop: 'stop_review',
} as const;

export { isReviewNode, isSecondReview, isWaivable };

/** The guidance of an accepted case when nobody wrote any. */
export const WAIVE_GUIDANCE = 'Accepted as it works now.';

/**
 * The step's fixed options, for a question the arbiter didn't write, in order (fix, accept, stop;
 * on a second review only accept and stop).
 */
export function stepOptions(input: EscalationInput): QuestionOption[] {
  const second = isSecondReview(input);
  const fix: QuestionOption = {
    id: NO_AI_OPTIONS.continue,
    label: 'Fix the findings',
    detail: 'The fixer gets one more pass at the findings; what you write goes to it as guidance.',
    recommended: true,
  };
  const accept: QuestionOption = {
    id: NO_AI_OPTIONS.waive,
    label: 'Accept how it works now',
    detail: 'The case stays as it works now; it is reported as waived, not passed.',
    recommended: false,
  };
  const stop: QuestionOption = {
    id: NO_AI_OPTIONS.stop,
    label: 'Stop the review',
    detail: 'The review ends; the repo’s PR stays a draft with the failing case named.',
    recommended: second,
  };
  if (second) return [accept, stop];
  if (input.engineTaskId === '@review') return [fix, accept, stop];
  return [fix, accept];
}

/** Why the step's recommended option is recommended, and that it applies after 24 hours. */
function stepRecommendation(input: EscalationInput): string {
  return isSecondReview(input)
    ? 'The fix passes are spent, so the review can only accept the case or stop. If nobody answers in 24 hours, the review stops.'
    : 'The spec is the best guide we have, so the fixer gets one more pass. If nobody answers in 24 hours, “Fix the findings” applies.';
}

/**
 * What each review step's question opens with (graph-execution's test-escalation spec): the live
 * tester escalates a case that conflicts with the spec, the engine escalates when the fix passes run out.
 */
const REVIEW_STEP_HEADLINES: Record<string, string> = {
  '@tester': 'The tester found a test case that conflicts with the spec',
  '@review': 'The review ran out of fix passes',
};

/** A review step's name, for the escalation's task title: `Review step @fixer` for one without a name of its own. */
export function reviewStepTitle(engineTaskId: string): string {
  if (engineTaskId === '@tester') return 'Live tester';
  if (engineTaskId === '@review') return 'Review';
  return `Review step ${engineTaskId}`;
}

/** How a question names what stopped: `Task 3 (“Title”)`, or the review step. */
function stoppedLabel(input: EscalationInput): string {
  if (!isReviewNode(input.engineTaskId))
    return `Task ${input.engineTaskId} (“${input.task.title}”)`;
  return input.engineTaskId === '@fixer'
    ? 'The review fixer'
    : `The review step ${input.engineTaskId}`;
}

/** The first line of a question the arbiter didn't write: `<what stopped> stopped: <reason> How should it go on?`. */
function stoppedPrompt(input: EscalationInput): string {
  const headline = REVIEW_STEP_HEADLINES[input.engineTaskId];
  return headline
    ? `${headline}: ${input.reason} How should it go on?`
    : `${stoppedLabel(input)} stopped: ${input.reason} How should it go on?`;
}

/** The guidance a review step gets when the user leaves its findings. */
export const LEAVE_FINDINGS_GUIDANCE =
  'Leave the findings you stopped on as they are: change nothing more for them and finish the review.';

export type EscalationEvent = Extract<EngineEvent, { type: 'escalation' }>;
type Decide = Extract<ArbiterVerdict, { kind: 'decide' }>;

export interface EscalationHandlerDeps {
  api: Pick<RunnerApi, 'emit' | 'flush'>;
  engine: Pick<EngineHandle, 'resolve'>;
  arbiter: Arbiter;
  config: Pick<RunnerConfig, 'autonomy' | 'prd' | 'repos'>;
  /** The run's tasks with their current states (the run phase keeps them up to date). */
  tasks: Map<string, PlannedTask & { state: TaskState }>;
  /** The repo folder of a repo full name, for added tasks. */
  repoDir(fullName: string): string;
  /**
   * The run repo ids a task added for this escalated task may go to (a sliced run: the repos the
   * escalated task's slice touches, the only ones it has worktrees and PRs for), or null for any.
   */
  addableRepos?(engineTaskId: string): ReadonlySet<string> | null;
  /** Registers the answer route of an escalation question (`routeAnswer` in `questions.ts`). */
  routeAnswer(questionId: string, route: AnswerRoute): void;
  /** Escalations waiting on the user, by question id (`ctx.state.escalationQuestions`). */
  pending?: Map<string, EscalationInput>;
  /** Defaults to every repo's test secret values. */
  secrets?: string[];
  /** Whether the engine reported `idle` (every task left blocked): a new question then reports `idle` again. */
  engineIdle?(): boolean;
}

export interface EscalationHandler {
  onEscalation(e: EscalationEvent): Promise<void>;
  onAnswer(questionId: string, answer: QuestionAnswer): Promise<void>;
}

/** 2 to 4 options with distinct ids, exactly one recommended. */
function validOptions(options: QuestionOption[]): boolean {
  return (
    options.length >= 2 &&
    options.length <= 4 &&
    options.filter((o) => o.recommended).length === 1 &&
    new Set(options.map((o) => o.id)).size === options.length
  );
}

/** The question built without AI, from the engine's reason and evidence, when the arbiter failed twice. */
function noAiQuestion(input: EscalationInput): ArbiterQuestion {
  if (hasStepOptions(input))
    return {
      prompt: stoppedPrompt(input),
      reason: input.reason,
      evidence: input.evidence,
      options: stepOptions(input),
      recommendationReason: `The arbiter could not review this. ${stepRecommendation(input)}`,
    };
  if (isReviewNode(input.engineTaskId))
    return {
      prompt: stoppedPrompt(input),
      reason: input.reason,
      evidence: input.evidence,
      options: [
        {
          id: NO_AI_OPTIONS.continue,
          label: 'Fix the findings',
          detail: 'The fixer keeps to the spec and fixes what the reviewers found.',
          recommended: true,
        },
        {
          id: NO_AI_OPTIONS.leave,
          label: 'Leave them as they are',
          detail: 'The fixer changes nothing more for these findings, and the run goes on.',
          recommended: false,
        },
      ],
      recommendationReason:
        'The arbiter could not review this, so the spec is the best guide we have. If nobody answers in 24 hours, this applies.',
    };
  return {
    prompt: stoppedPrompt(input),
    reason: input.reason,
    evidence: input.evidence,
    options: [
      {
        id: NO_AI_OPTIONS.continue,
        label: 'Continue as planned',
        detail: 'The agent keeps to the spec as written.',
        recommended: true,
      },
      {
        id: NO_AI_OPTIONS.drop,
        label: 'Drop this task',
        detail: 'It and the tasks that depend on it are left out; the rest continues.',
        recommended: false,
      },
    ],
    recommendationReason:
      'The arbiter could not review this, so the spec is the best guide we have. If nobody answers in 24 hours, this applies.',
  };
}

/** The question asked when the arbiter overstepped the run's autonomy and decided anyway. */
function fallbackQuestion(
  input: EscalationInput,
  proposal: Decide | null,
): ArbiterQuestion {
  if (hasStepOptions(input)) {
    // The option that does what the arbiter proposed becomes `b`; one the step doesn't offer isn't shown.
    const target = proposal ? proposedOption(proposal) : null;
    const options = stepOptions(input).map((o) =>
      proposal && o.id === target
        ? { ...o, id: 'b', label: 'Do what the arbiter proposes', detail: proposal.summary }
        : o,
    );
    const shown = options.some((o) => o.id === 'b');
    return {
      prompt: stoppedPrompt(input),
      reason: input.reason,
      evidence: input.evidence,
      options,
      recommendationReason: proposal && shown
        ? `The arbiter proposed: ${proposal.summary} This run's autonomy doesn't let it do that alone. ${stepRecommendation(input)}`
        : stepRecommendation(input),
    };
  }
  const options = FAKE_OPTIONS.map((o) => ({ ...o }));
  if (proposal)
    options[1] = {
      id: 'b',
      label: 'Do what the arbiter proposes',
      detail: proposal.summary,
      recommended: false,
    };
  return {
    prompt: stoppedPrompt(input),
    reason: input.reason,
    evidence: input.evidence,
    options,
    recommendationReason: proposal
      ? `The arbiter proposed: ${proposal.summary} This run's autonomy doesn't let it do that alone.`
      : 'The spec is the best guide we have.',
  };
}

/** The step option a held-back decision matches: accept for `waive_cases`, fix for a continue. */
function proposedOption(proposal: Decide): string | null {
  if (proposal.action === 'waive_cases') return NO_AI_OPTIONS.waive;
  if (proposal.action === 'continue_as_planned' || proposal.action === 'adjust_plan')
    return NO_AI_OPTIONS.continue;
  return null;
}

/**
 * The dependencies an `edit` may give a task: known tasks of the same repo, not the task itself,
 * and none that would close a cycle. Anything else is dropped with a warning, so a bad edit
 * can't leave the graph pointing at a missing task or waiting on itself.
 */
export function checkedDependsOn(
  tasks: Map<string, Pick<PlannedTask, 'engineTaskId' | 'runRepoId' | 'dependsOn'>>,
  taskId: string,
  wanted: string[],
): string[] {
  const self = tasks.get(taskId);
  const reaches = (from: string, target: string): boolean => {
    const seen = new Set<string>();
    const stack = [from];
    while (stack.length) {
      const id = stack.pop()!;
      if (id === target) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      stack.push(...(tasks.get(id)?.dependsOn ?? []));
    }
    return false;
  };
  const out: string[] = [];
  for (const d of new Set(wanted)) {
    const dep = tasks.get(d);
    const bad =
      d === taskId
        ? 'the task itself'
        : !dep
          ? 'an unknown task'
          : self && dep.runRepoId !== self.runRepoId
            ? 'a task of another repo'
            : reaches(d, taskId)
              ? 'a task that depends on it'
              : null;
    if (bad) {
      log.warn('plan change: dependency skipped', { taskId, dependsOn: d, why: bad });
      continue;
    }
    out.push(d);
  }
  return out;
}

/** A decision and, for "Stop the review", the engine's `stop` instead of its resolution. */
interface Outcome {
  decision: ArbiterAnswerDecision;
  stop?: true;
}

export function createEscalationHandler(
  deps: EscalationHandlerDeps,
): EscalationHandler {
  const secrets = deps.secrets ?? secretValues(deps.config as RunnerConfig);
  const pending = deps.pending ?? new Map<string, EscalationInput>();
  /** A decision the autonomy level held back, offered to the user as option `b`. */
  const proposals = new Map<string, Decide>();
  const r = (s: string) => redact(s, secrets);
  const rOpt = (s: string | undefined | null) => (s == null ? null : r(s));
  const redactChanges = (changes: PlanChange[]): PlanChange[] =>
    changes.map((c) =>
      c.op === 'add'
        ? { ...c, title: r(c.title), spec: r(c.spec) }
        : c.op === 'edit'
          ? {
              ...c,
              ...(c.title !== undefined ? { title: r(c.title) } : {}),
              ...(c.spec !== undefined ? { spec: r(c.spec) } : {}),
            }
          : c,
    );

  const inputOf = (e: EscalationEvent): EscalationInput => {
    const task = deps.tasks.get(e.engineTaskId);
    return {
      escalationId: e.escalationId,
      engineTaskId: e.engineTaskId,
      category: e.category,
      reason: r(e.reason),
      ...(e.engineQuestions?.length
        ? { engineQuestions: e.engineQuestions.map(r) }
        : {}),
      evidence: redactEvidence(e.evidence, secrets),
      findings: [...e.findings],
      cases: [...e.cases],
      ...(e.reviewEscalation ? { reviewEscalation: e.reviewEscalation } : {}),
      autonomy: deps.config.autonomy,
      prd: deps.config.prd,
      task: {
        engineTaskId: e.engineTaskId,
        title:
          task?.title ??
          (isReviewNode(e.engineTaskId)
            ? reviewStepTitle(e.engineTaskId)
            : `Task ${e.engineTaskId}`),
        spec: task?.spec ?? '',
        state: task?.state ?? 'escalated',
      },
      tasks: [...deps.tasks.values()].map((t) => ({
        engineTaskId: t.engineTaskId,
        title: t.title,
        state: t.state,
        dependsOn: [...t.dependsOn],
      })),
    };
  };

  /** The engine's resolution of a decision; it also keeps `deps.tasks` in step with the plan. */
  const resolutionOf = (
    input: EscalationInput,
    d: ArbiterAnswerDecision,
  ): Resolution => {
    if (d.action === 'waive_cases')
      return {
        kind: 'continue',
        guidance: d.guidance ?? WAIVE_GUIDANCE,
        waive: [...(input.findings ?? [])],
      };
    if (d.action === 'drop_tasks') {
      const ids = d.planChanges
        .filter((c) => c.op === 'remove')
        .map((c) => c.engineTaskId);
      // A review step isn't a task the engine can drop: it leaves its findings instead.
      if (ids.length === 0 && isReviewNode(input.engineTaskId))
        return { kind: 'continue', guidance: LEAVE_FINDINGS_GUIDANCE };
      return {
        kind: 'drop',
        engineTaskIds: ids.length > 0 ? ids : [input.engineTaskId],
      };
    }
    if (d.planChanges.length === 0)
      return { kind: 'continue', guidance: d.guidance ?? '' };
    const planChanges: Extract<Resolution, { kind: 'change' }>['planChanges'] =
      [];
    for (const c of d.planChanges) {
      if (c.op === 'add') {
        const repo = deps.config.repos.find((x) => x.fullName === c.repo);
        if (!repo) {
          log.warn('plan change adds a task to an unknown repo, skipped', {
            engineTaskId: c.engineTaskId,
            repo: c.repo,
          });
          continue;
        }
        const spec = {
          engineTaskId: c.engineTaskId,
          runRepoId: repo.runRepoId,
          title: c.title,
          spec: c.spec,
          dependsOn: c.dependsOn,
        };
        planChanges.push({
          op: 'add',
          task: { ...spec, repoDir: deps.repoDir(repo.fullName) },
        });
        if (!deps.tasks.has(c.engineTaskId))
          deps.tasks.set(c.engineTaskId, { ...spec, state: 'not_started' });
      } else if (c.op === 'edit') {
        const dependsOn =
          c.dependsOn === undefined
            ? undefined
            : checkedDependsOn(deps.tasks, c.engineTaskId, c.dependsOn);
        planChanges.push({
          op: 'edit',
          task: {
            engineTaskId: c.engineTaskId,
            ...(c.title !== undefined ? { title: c.title } : {}),
            ...(c.spec !== undefined ? { spec: c.spec } : {}),
            ...(dependsOn !== undefined ? { dependsOn } : {}),
          },
        });
        const t = deps.tasks.get(c.engineTaskId);
        if (t) {
          if (c.title !== undefined) t.title = c.title;
          if (c.spec !== undefined) t.spec = c.spec;
          if (dependsOn !== undefined) t.dependsOn = dependsOn;
        }
      } else {
        planChanges.push({
          op: 'remove',
          task: { engineTaskId: c.engineTaskId },
        });
      }
    }
    return { kind: 'change', planChanges };
  };

  /** Drops added tasks the escalated task's slice can't take (a repo it doesn't touch). */
  const fit = <D extends ArbiterAnswerDecision>(
    input: EscalationInput,
    d: D,
  ): D => {
    const allowed = deps.addableRepos?.(input.engineTaskId) ?? null;
    if (!allowed) return d;
    const planChanges = d.planChanges.filter((c) => {
      if (c.op !== 'add') return true;
      const repo = deps.config.repos.find((x) => x.fullName === c.repo);
      if (repo && allowed.has(repo.runRepoId)) return true;
      log.warn(
        'plan change adds a task to a repo the slice doesn’t touch, skipped',
        { engineTaskId: c.engineTaskId, repo: c.repo },
      );
      return false;
    });
    return planChanges.length === d.planChanges.length
      ? d
      : { ...d, planChanges };
  };

  const emitDecision = (
    input: EscalationInput,
    d: ArbiterAnswerDecision,
    by: { decidedBy: 'arbiter' | 'user'; questionId: string | null },
  ) => {
    deps.api.emit({
      type: 'decision_made',
      decisionId: uuidv7(),
      decidedBy: by.decidedBy,
      escalationId: input.escalationId,
      questionId: by.questionId,
      action: d.action,
      summary: r(d.summary),
      reasoning: r(d.reasoning),
      guidance: rOpt(d.guidance),
      planChanges: redactChanges(d.planChanges),
    });
  };

  /** Questions built without AI, by question id: the arbiter can't read their answers either. */
  const noAi = new Set<string>();

  /** One failure of the arbiter: an `agent_invalid` ops alert (through a `work`-free `error` event). */
  const arbiterFailed = (input: EscalationInput, attempt: number, why: string) => {
    log.warn('the arbiter failed on an escalation', {
      escalationId: input.escalationId,
      attempt,
      why,
    });
    deps.api.emit({
      type: 'error',
      kind: 'ours',
      step: `agent_invalid:arbiter:${input.escalationId}`,
      cause: r(`The arbiter failed (attempt ${attempt} of ${ARBITER_ATTEMPTS}): ${why}`).slice(0, 2000),
    });
  };

  /** The arbiter's verdict; an invalid reply or an error is retried once. Null after 2 failures. */
  const review = async (
    input: EscalationInput,
  ): Promise<ArbiterVerdict | null> => {
    for (let attempt = 1; attempt <= ARBITER_ATTEMPTS; attempt++) {
      try {
        const v = await deps.arbiter.review(input);
        const stepProblem =
          v.kind === 'ask' && hasStepOptions(input)
            ? stepOptionsProblem(input, v.question.options)
            : null;
        if (v.kind === 'decide' && v.action === 'waive_cases' && !isWaivable(input))
          arbiterFailed(input, attempt, 'waive_cases on an escalation without findings to waive');
        else if (v.kind === 'ask' && !validOptions(v.question.options))
          arbiterFailed(input, attempt, 'the question has invalid options');
        else if (stepProblem)
          arbiterFailed(input, attempt, `the review step's options don't fit it: ${stepProblem}`);
        else return v;
      } catch (err) {
        arbiterFailed(input, attempt, String(err));
      }
    }
    return null;
  };

  const ask = async (input: EscalationInput, question: ArbiterQuestion) => {
    const questionId = uuidv7();
    const merged = new Set(
      input.tasks
        .filter((t) => t.state === 'merged')
        .map((t) => t.engineTaskId),
    );
    // A review step blocks no task: its node isn't one.
    const blocks = isReviewNode(input.engineTaskId)
      ? []
      : withDependents(input.tasks, input.engineTaskId).filter(
          (id) => !merged.has(id),
        );
    pending.set(questionId, input);
    deps.routeAnswer(questionId, (answer) =>
      handler.onAnswer(questionId, answer),
    );
    deps.api.emit({
      type: 'question_opened',
      questionId,
      kind: 'escalation',
      escalationId: input.escalationId,
      parentQuestionId: null,
      blocksEngineTaskIds: blocks,
      prompt: r(question.prompt),
      reason: r(question.reason),
      evidence: question.evidence
        ? redactEvidence(question.evidence, secrets)
        : null,
      options: question.options.map((o) => ({
        ...o,
        label: r(o.label),
        detail: r(o.detail),
      })),
      recommendationReason: r(question.recommendationReason),
    });
    if (deps.engineIdle?.()) deps.api.emit({ type: 'idle' });
    await deps.api.flush();
    return questionId;
  };

  /** The decision for an answer to the no-AI question: no arbiter reads it. */
  const noAiDecision = (
    input: EscalationInput,
    answer: QuestionAnswer,
  ): ArbiterAnswerDecision => {
    const text = answer.text?.trim() || undefined;
    if (answer.optionId === NO_AI_OPTIONS.leave) {
      return {
        action: 'continue_as_planned',
        summary: 'Left the findings as they are.',
        reasoning: 'You chose to leave the findings the fixer stopped on.',
        guidance: text ? `${LEAVE_FINDINGS_GUIDANCE}\n\n${text}` : LEAVE_FINDINGS_GUIDANCE,
        planChanges: [],
      };
    }
    // A review step can't be dropped: any other answer continues it.
    if (answer.optionId === NO_AI_OPTIONS.drop && !isReviewNode(input.engineTaskId)) {
      const merged = new Set(
        input.tasks.filter((t) => t.state === 'merged').map((t) => t.engineTaskId),
      );
      const ids = withDependents(input.tasks, input.engineTaskId).filter(
        (id) => !merged.has(id),
      );
      return {
        action: 'drop_tasks',
        summary: `Dropped ${ids.length === 1 ? 'task' : 'tasks'} ${ids.join(', ')}.`,
        reasoning: 'You chose to drop this task and the tasks that depend on it.',
        planChanges: ids.map((engineTaskId) => ({ op: 'remove', engineTaskId })),
      };
    }
    return {
      action: 'continue_as_planned',
      summary: isReviewNode(input.engineTaskId)
        ? 'The fixer fixes the findings as planned.'
        : `Continue task ${input.engineTaskId} as planned.`,
      reasoning: text
        ? 'You answered in your own words; the agent gets them as guidance.'
        : 'You chose to continue as planned.',
      ...(text ? { guidance: text } : {}),
      planChanges: [],
    };
  };

  /**
   * The decision for an answer to the arbiter's own review step question: the chosen option's id
   * says what happens; the arbiter writes the fixer's guidance, and reads an answer in the user's
   * own words. When the arbiter fails, the option's detail and the user's words are the guidance.
   */
  const arbiterStepDecision = async (
    input: EscalationInput,
    answer: QuestionAnswer,
    options: QuestionOption[],
  ): Promise<Outcome> => {
    const text = answer.text?.trim() || undefined;
    const second = isSecondReview(input);
    const option = options.find((o) => o.id === answer.optionId);
    let action = stepActionOf(answer.optionId);
    // An expired question never waives (its recommended option is never an accept; this guards it).
    if (action === 'waive_cases' && answer.byExpiry)
      action = second ? 'stop_review' : 'continue_as_planned';
    const chose = option ? `You chose “${option.label}”.` : '';
    const stop = (reasoning: string, guidance?: string): Outcome => ({
      decision: {
        action: 'other',
        summary: 'Stopped the review.',
        reasoning,
        ...(guidance ? { guidance } : {}),
        planChanges: [],
      },
      stop: true,
    });
    const waive = (guidance?: string): Outcome => {
      const what = (input.cases ?? []).length > 0 ? input.cases : input.findings;
      return {
        decision: {
          action: 'waive_cases',
          summary: `Accepted how it works now: ${what.join(', ')}.`,
          reasoning: `${chose || 'You chose to accept the case as it works now.'} It is reported as waived.`,
          guidance: guidance ?? WAIVE_GUIDANCE,
          planChanges: [],
        },
      };
    };
    if (action === 'stop_review')
      return stop(
        answer.byExpiry
          ? 'Nobody answered in 24 hours, so the recommended option applies.'
          : chose || 'You chose to stop the review.',
        text,
      );
    if (action === 'waive_cases') return waive(text);

    // One more fix pass, or the user's own words: the arbiter reads the answer.
    const guidanceOf = (d?: ArbiterAnswerDecision) =>
      d?.guidance?.trim() ||
      [option?.detail, text].filter(Boolean).join('\n\n') ||
      undefined;
    let read: ArbiterAnswerDecision | null = null;
    try {
      read = await deps.arbiter.resolveAnswer(input, {
        ...(answer.optionId ? { optionId: answer.optionId } : {}),
        ...(text ? { text } : {}),
      });
    } catch (err) {
      log.warn('the arbiter could not read the answer, the option’s own words apply', {
        escalationId: input.escalationId,
        error: String(err),
      });
    }
    if (!action) {
      // The user's own words: the arbiter's reading decides between the step's actions.
      if (read?.action === 'waive_cases') return waive(read.guidance ?? text);
      if (second || (read?.action === 'other' && input.engineTaskId === '@review'))
        return stop(read?.reasoning ?? 'You answered in your own words.', text);
    }
    // The fix passes are spent on a second review: anything but accept stops it.
    if (second) return stop(chose || 'The fix passes are spent.', text);
    const guidance = guidanceOf(read ?? undefined);
    return {
      decision: {
        action: 'continue_as_planned',
        summary: read?.summary ?? `The fixer gets one more pass: ${option?.label ?? 'with your words as guidance'}.`,
        reasoning:
          read?.reasoning ??
          (answer.byExpiry
            ? 'Nobody answered in 24 hours, so the recommended option applies.'
            : chose || 'You answered in your own words; the fixer gets them as guidance.'),
        ...(guidance ? { guidance } : {}),
        planChanges: [],
      },
    };
  };

  /** The decision for an answer to a question with the step's fixed options: no arbiter reads it. */
  const stepDecision = (
    input: EscalationInput,
    answer: QuestionAnswer,
    proposal: Decide | undefined,
  ): Outcome => {
    const text = answer.text?.trim() || undefined;
    const second = isSecondReview(input);
    const proposed = proposal && answer.optionId === 'b' ? proposedOption(proposal) : null;
    const id = proposed ?? stepActionOf(answer.optionId);
    // An expired question never waives: its recommended option applies (fix, or stop on a second review).
    if (id === NO_AI_OPTIONS.waive && !answer.byExpiry) {
      const what = (input.cases ?? []).length > 0 ? input.cases : input.findings;
      return {
        decision: {
          action: 'waive_cases',
          summary: `Accepted how it works now: ${what.join(', ')}.`,
          reasoning: 'You chose to accept the case as it works now; it is reported as waived.',
          guidance: text ?? (proposed ? proposal?.guidance : undefined) ?? WAIVE_GUIDANCE,
          planChanges: [],
        },
      };
    }
    // The fix passes are spent on a second review: anything but accept stops it.
    if (id === NO_AI_OPTIONS.stop || second)
      return {
        decision: {
          action: 'other',
          summary: 'Stopped the review.',
          reasoning: answer.byExpiry
            ? 'Nobody answered in 24 hours, so the recommended option applies.'
            : 'You chose to stop the review.',
          ...(text ? { guidance: text } : {}),
          planChanges: [],
        },
        stop: true,
      };
    if (proposal && proposed === NO_AI_OPTIONS.continue)
      return { decision: proposal };
    return {
      decision: {
        action: 'continue_as_planned',
        summary: 'The fixer fixes the findings with guidance.',
        reasoning: text
          ? 'You chose one more fix pass; the fixer gets your words as guidance.'
          : 'You chose one more fix pass.',
        ...(text ? { guidance: text } : {}),
        planChanges: [],
      },
    };
  };

  /**
   * The engine refused a resolution (graph-execution 2.0.8: `fix_budget_spent`, `invalid_waive`,
   * `unknown_finding`): log its message and ask the question built without AI again, so the
   * escalation stays answerable. `fix_budget_spent` means the fix passes are spent: the new
   * question is a second review's (accept or stop, never fix).
   */
  const askAgain = async (input: EscalationInput, err: unknown) => {
    const message = err instanceof Error ? err.message : String(err);
    log.warn('graph-execution refused the resolution, asking again', {
      escalationId: input.escalationId,
      error: message,
    });
    const retry: EscalationInput =
      input.engineTaskId === '@review' && /fix_budget_spent/.test(message)
        ? { ...input, reviewEscalation: 2 }
        : input;
    const questionId = await ask(retry, noAiQuestion(retry));
    noAi.add(questionId);
  };

  const handler: EscalationHandler = {
    async onEscalation(e) {
      const input = inputOf(e);
      deps.api.emit({
        type: 'escalation_opened',
        escalationId: e.escalationId,
        engineTaskId: e.engineTaskId,
        category: e.category,
        reason: input.reason,
        evidence: input.evidence,
      });

      let verdict = await review(input);
      let proposal: Decide | null = null;
      // A second review can't continue without waiving: anything but accept becomes the step's question.
      const overstep =
        verdict?.kind === 'decide' &&
        ((input.autonomy === 'ask' && !isOrderFix(verdict)) ||
          (isSecondReview(input) && verdict.action !== 'waive_cases'));
      if (verdict?.kind === 'decide' && overstep) {
        log.warn(
          'the arbiter decided beyond the run’s autonomy, asking the user instead',
          {
            escalationId: e.escalationId,
            autonomy: input.autonomy,
            action: verdict.action,
          },
        );
        proposal = verdict;
        // A waivable escalation's options are fixed: no second question from the arbiter.
        verdict = hasStepOptions(input)
          ? null
          : await review({ ...input, autonomy: 'ask' });
      }

      if (verdict?.kind === 'decide' && !proposal) {
        const decision = fit(input, verdict);
        // `decision_made` only once the engine accepted the resolution.
        try {
          await deps.engine.resolve(e.escalationId, resolutionOf(input, decision));
        } catch (err) {
          await askAgain(input, err);
          return;
        }
        emitDecision(input, decision, {
          decidedBy: 'arbiter',
          questionId: null,
        });
        return;
      }

      // The arbiter's own question, a review step's too (its options were checked against the
      // step in `review`); without one: the held-back proposal as option `b`, or, when the
      // arbiter failed twice, the question built without AI.
      const own = verdict?.kind === 'ask' ? verdict.question : null;
      const question =
        own ?? (proposal ? fallbackQuestion(input, proposal) : null);
      const questionId = await ask(input, question ?? noAiQuestion(input));
      if (!question) noAi.add(questionId);
      else if (own && hasStepOptions(input))
        // Kept with the pending escalation (and its checkpoint), so the answer survives a resume.
        pending.set(questionId, { ...input, stepQuestionOptions: own.options });
      else if (
        proposal &&
        !own &&
        question.options.some((o) => o.id === 'b')
      )
        proposals.set(questionId, proposal);
    },

    async onAnswer(questionId, answer) {
      const input = pending.get(questionId);
      if (!input) {
        log.info(
          'answer for an escalation question this runner doesn’t have, ignored',
          { questionId },
        );
        return;
      }
      const proposal = proposals.get(questionId);
      // The answer is judged against the tasks as they are now, not when the question was asked.
      const now: EscalationInput = {
        ...input,
        tasks: [...deps.tasks.values()].map((t) => ({
          engineTaskId: t.engineTaskId,
          title: t.title,
          state: t.state,
          dependsOn: [...t.dependsOn],
        })),
      };
      // A review step's answer: the chosen option's action applies (the arbiter's own question,
      // or the step's fixed options when the arbiter didn't write one).
      const stepQuestion = input.stepQuestionOptions;
      const outcome: Outcome = stepQuestion
        ? await arbiterStepDecision(now, answer, stepQuestion)
        : hasStepOptions(now)
          ? stepDecision(now, answer, proposal)
          : {
            decision: noAi.has(questionId)
              ? noAiDecision(now, answer)
              : proposal && answer.optionId === 'b'
                ? proposal
                : await deps.arbiter.resolveAnswer(now, {
                    ...(answer.optionId ? { optionId: answer.optionId } : {}),
                    ...(answer.text ? { text: answer.text } : {}),
                  }),
          };
      const decision: ArbiterAnswerDecision = fit(now, outcome.decision);
      try {
        await deps.engine.resolve(
          input.escalationId,
          outcome.stop ? { kind: 'stop' } : resolutionOf(now, decision),
        );
      } catch (err) {
        // The server holds this question as answered: the escalation gets a new one.
        pending.delete(questionId);
        proposals.delete(questionId);
        noAi.delete(questionId);
        await askAgain(now, err);
        return;
      }
      // An expired question's decision is recorded by the server (by arbiter, "no answer in 24 hours").
      if (!answer.byExpiry)
        emitDecision(now, decision, { decidedBy: 'user', questionId });
      deps.api.emit({
        type: 'escalation_resolved',
        escalationId: input.escalationId,
        outcome: decision.action === 'drop_tasks' ? 'dropped' : 'resolved',
      });
      pending.delete(questionId);
      proposals.delete(questionId);
      noAi.delete(questionId);
      await deps.api.flush();
    },
  };
  return handler;
}

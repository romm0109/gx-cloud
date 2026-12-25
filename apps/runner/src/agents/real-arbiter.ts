import {
  DecisionAction,
  PlanChange,
  QuestionOption,
  type Evidence,
} from '@graph-execution-cloud/contracts';
import { z } from 'zod';
import { fillPrompt, loadPrompt, runAgentJson } from './agent-cli.js';
import { FakeArbiter, withDependents } from './fake-arbiter.js';
import { isOrderFix } from './order-fix.js';
import {
  hasStepOptions,
  isSecondReview,
  stepActionOf,
  stepOptionsProblem,
} from './review-options.js';
import { type RealAgentOptions, aiWaitOptions } from './real-setup-agent.js';
import type {
  Arbiter,
  ArbiterAnswerDecision,
  ArbiterQuestion,
  ArbiterVerdict,
  Assumption,
  Autonomy,
  DraftQuestion,
  EscalationInput,
} from './types.js';

export const ARBITER_TIMEOUT_MS = 15 * 60_000;
/** The PRD is cut to this many characters in the arbiter's prompts. */
export const PRD_EXCERPT_CHARS = 60_000;

const Options = z
  .array(QuestionOption)
  .min(2)
  .max(4)
  .refine(
    (o) => o.filter((x) => x.recommended).length === 1,
    'Exactly one option must be recommended.',
  )
  .refine(
    (o) => new Set(o.map((x) => x.id)).size === o.length,
    'Option ids must be distinct.',
  );

const Decision = z.object({
  kind: z.literal('decide'),
  action: z.enum([
    'continue_as_planned',
    'adjust_plan',
    'drop_tasks',
    'abandon_run',
    'waive_cases',
  ]),
  summary: z.string().min(1),
  reasoning: z.string().min(1),
  guidance: z.string().optional(),
  planChanges: z.array(PlanChange).default([]),
});
type Decision = z.infer<typeof Decision>;

/** What the arbiter's model replies to an escalation. */
export const ArbiterReply = z.discriminatedUnion('kind', [
  Decision,
  z.object({
    kind: z.literal('ask'),
    question: z.object({
      prompt: z.string().min(1),
      reason: z.string().min(1),
      options: Options,
      recommendationReason: z.string().min(1),
    }),
  }),
]);
export type ArbiterReply = z.infer<typeof ArbiterReply>;

export const AnswerReply = z.object({
  action: DecisionAction,
  summary: z.string().min(1),
  reasoning: z.string().min(1),
  guidance: z.string().optional(),
  planChanges: z.array(PlanChange).default([]),
});

export const AssumeReply = z.object({
  optionId: z.string().min(1),
  summary: z.string().min(1),
  reasoning: z.string().min(1),
});

/** Option ids of the questions the arbiter writes when a decision is beyond the run's autonomy. */
export const HELD_BACK_OPTIONS = {
  proposal: 'proposal',
  continue: 'continue',
  drop: 'drop',
} as const;

/**
 * Whether the run's autonomy lets the arbiter make `d` alone, enforced in code: `ask` nothing
 * but an order fix (`isOrderFix`); `decide` anything except abandoning the whole run.
 */
export function mayDecide(
  autonomy: Autonomy,
  d: Decision,
  tasks: EscalationInput['tasks'],
): boolean {
  if (d.action === 'abandon_run') return false;
  if (isOrderFix(d)) return true;
  if (autonomy === 'ask') return false;
  if (d.action === 'drop_tasks') {
    // Dropping every task that isn't merged is abandoning the run.
    const removed = new Set(
      d.planChanges.filter((c) => c.op === 'remove').map((c) => c.engineTaskId),
    );
    const left = tasks.filter(
      (t) =>
        t.state !== 'merged' &&
        t.state !== 'dropped' &&
        !removed.has(t.engineTaskId),
    );
    return left.length > 0;
  }
  return true;
}

/** A review step's escalation with findings (`@tester`, `@review`, `@fixer`): the only one `waive_cases` fits. */
const waivable = (input: EscalationInput) =>
  input.engineTaskId.startsWith('@') && (input.findings ?? []).length > 0;

/** The `check` that makes a `waive_cases` reply invalid on an escalation it doesn't fit. */
const waiveCheck =
  (input: EscalationInput) =>
  (r: object): string | null =>
    'action' in r && r.action === 'waive_cases' && !waivable(input)
      ? 'waive_cases is valid only on a review step with findings, never on a task'
      : null;

/** The `check` of an escalation's reply: `waiveCheck`, and a review step's options must fit it. */
const reviewCheck =
  (input: EscalationInput) =>
  (r: ArbiterReply): string | null => {
    const waive = waiveCheck(input)(r);
    if (waive) return waive;
    if (r.kind !== 'ask' || !hasStepOptions(input)) return null;
    const problem = stepOptionsProblem(input, r.question.options);
    return problem ? `this review step's question: ${problem}` : null;
  };

const listText = (items: string[] | undefined) =>
  items?.length ? items.join(', ') : '(none)';

const listLines = (items: string[] | undefined) =>
  items?.length ? items.map((i) => `- ${i}`).join('\n') : '(none)';

function evidenceText(evidence: Evidence[]): string {
  if (evidence.length === 0) return '(none)';
  return evidence
    .map((e) =>
      e.type === 'spec'
        ? `From the spec:\n> ${e.quote.split('\n').join('\n> ')}`
        : e.type === 'note'
          ? `What the engine reported:\n${e.text}`
          : `${e.path}:${e.lines}\n\`\`\`\n${e.snippet.map((l) => `${l.n} ${l.code}`).join('\n')}\n\`\`\``,
    )
    .join('\n\n');
}

function tasksText(tasks: EscalationInput['tasks']): string {
  return tasks
    .map(
      (t) =>
        `- ${t.engineTaskId} [${t.state}] ${t.title}${t.dependsOn.length ? ` (depends on ${t.dependsOn.join(', ')})` : ''}`,
    )
    .join('\n');
}

const excerpt = (prd: string) =>
  prd.length > PRD_EXCERPT_CHARS
    ? `${prd.slice(0, PRD_EXCERPT_CHARS)}\n\n… (cut)`
    : prd;

/**
 * The arbiter (PRD 6.6, 7.8) on the run's CLI (Claude Code or Codex): reviews escalations, writes questions, turns
 * answers into decisions, and answers planning questions under Full autonomy. Whatever the model
 * replies, the autonomy rules are applied in code after parsing: a decision beyond them
 * becomes a question whose recommended option is that decision.
 */
export class RealArbiter implements Arbiter {
  /** Decisions held back by the autonomy rules, by escalation id: option `proposal` applies them. */
  private readonly proposals = new Map<string, ArbiterAnswerDecision>();
  /** The question asked for each escalation, so the answer is read against it. */
  private readonly questions = new Map<string, ArbiterQuestion>();
  private readonly fallback = new FakeArbiter();

  constructor(
    private readonly opts: RealAgentOptions & { prd: () => string },
  ) {}

  private claude<S extends z.ZodType>(
    schema: S,
    agent: string,
    prompt: string,
    check?: (v: z.infer<S>) => string | null,
  ) {
    return runAgentJson(schema, {
      agent,
      prompt,
      cwd: this.opts.workdir,
      provider: this.opts.provider ?? 'claude',
      ...(this.opts.model ? { model: this.opts.model } : {}),
      timeoutMs: this.opts.timeoutMs ?? ARBITER_TIMEOUT_MS,
      allowTools: false,
      secrets: this.opts.secrets(),
      ...(this.opts.home ? { home: this.opts.home } : {}),
      ...(this.opts.env ? { env: this.opts.env } : {}),
      ...aiWaitOptions(this.opts, 'arbiter'),
      ...(check ? { check } : {}),
    });
  }

  async review(input: EscalationInput): Promise<ArbiterVerdict> {
    const prompt = fillPrompt(loadPrompt('arbiter'), {
      autonomy: input.autonomy,
      category: input.category,
      taskId: input.task.engineTaskId,
      taskTitle: input.task.title,
      taskState: input.task.state,
      reason: input.reason,
      engineQuestions: listLines(input.engineQuestions),
      evidence: evidenceText(input.evidence),
      taskSpec: input.task.spec || '(empty)',
      findings: listText(input.findings),
      cases: listText(input.cases),
      reviewEscalation: input.reviewEscalation
        ? String(input.reviewEscalation)
        : '(none)',
      tasks: tasksText(input.tasks),
      prd: excerpt(input.prd),
    });
    const reply = await this.claude(
      ArbiterReply,
      'arbiter',
      prompt,
      reviewCheck(input),
    );

    if (reply.kind === 'ask') {
      const question: ArbiterQuestion = {
        ...reply.question,
        evidence: input.evidence,
      };
      this.questions.set(input.escalationId, question);
      return { kind: 'ask', question };
    }
    // Whatever the autonomy: the runner holds it back under `ask` and offers it as the step's option.
    if (reply.action === 'waive_cases') {
      return {
        kind: 'decide',
        action: 'waive_cases',
        summary: reply.summary,
        reasoning: reply.reasoning,
        ...(reply.guidance ? { guidance: reply.guidance } : {}),
        planChanges: [],
      };
    }
    if (mayDecide(input.autonomy, reply, input.tasks)) {
      return {
        kind: 'decide',
        action: reply.action as
          'continue_as_planned' | 'adjust_plan' | 'drop_tasks',
        summary: reply.summary,
        reasoning: reply.reasoning,
        ...(reply.guidance ? { guidance: reply.guidance } : {}),
        planChanges: reply.planChanges,
      };
    }
    const question = this.heldBack(input, reply);
    this.questions.set(input.escalationId, question);
    return { kind: 'ask', question };
  }

  /** The question for a decision the autonomy rules hold back; its recommended option is that decision. */
  private heldBack(input: EscalationInput, d: Decision): ArbiterQuestion {
    if (hasStepOptions(input)) return this.heldBackStep(input, d);
    if (d.action !== 'abandon_run') {
      this.proposals.set(input.escalationId, {
        action: d.action,
        summary: d.summary,
        reasoning: d.reasoning,
        ...(d.guidance ? { guidance: d.guidance } : {}),
        planChanges: d.planChanges,
      });
    }
    const options: QuestionOption[] = [];
    if (d.action !== 'abandon_run') {
      options.push({
        id: HELD_BACK_OPTIONS.proposal,
        label: 'Do what the arbiter recommends',
        detail: d.summary,
        recommended: true,
      });
    }
    if (d.action !== 'continue_as_planned') {
      options.push({
        id: HELD_BACK_OPTIONS.continue,
        label: 'Continue as planned',
        detail: 'The agent keeps to the spec as written.',
        recommended: d.action === 'abandon_run',
      });
    }
    if (d.action !== 'drop_tasks') {
      options.push({
        id: HELD_BACK_OPTIONS.drop,
        label: 'Drop this task and its dependents',
        detail: 'They are left out of the run; the rest continues.',
        recommended: false,
      });
    }
    return {
      prompt: `Task ${input.engineTaskId} (“${input.task.title}”) stopped: ${input.reason} How should it go on?`,
      reason: input.reason,
      evidence: input.evidence,
      options,
      recommendationReason:
        d.action === 'abandon_run'
          ? `The arbiter suggested abandoning the run (${d.summary}); only you can decide that. ${d.reasoning}`
          : `${d.reasoning} This run's autonomy (${input.autonomy}) doesn't let the arbiter do this alone.`,
    };
  }

  /**
   * A review step's held-back decision (a fix pass, under `ask`): asked with the step's actions
   * as option ids, the proposal as the recommended fix. On a second `@review` there is no fix pass
   * left, so the question is accept or stop, stop recommended.
   */
  private heldBackStep(input: EscalationInput, d: Decision): ArbiterQuestion {
    const second = isSecondReview(input);
    if (!second && d.action !== 'abandon_run')
      this.proposals.set(input.escalationId, {
        action: 'continue_as_planned',
        summary: d.summary,
        reasoning: d.reasoning,
        ...(d.guidance ? { guidance: d.guidance } : {}),
        planChanges: [],
      });
    const options: QuestionOption[] = [];
    if (!second)
      options.push({
        id: 'continue_as_planned',
        label: 'Do what the arbiter recommends',
        detail: d.guidance ? `${d.summary} ${d.guidance}` : d.summary,
        recommended: true,
      });
    options.push({
      id: 'waive_cases',
      label: 'Accept how it works now',
      detail: 'The cases stay as they work now; they are reported as waived, not passed.',
      recommended: false,
    });
    if (input.engineTaskId === '@review')
      options.push({
        id: 'stop_review',
        label: 'Stop the review',
        detail: 'The review ends; the PR stays a draft with the open findings named.',
        recommended: second,
      });
    return {
      prompt: `The review needs your decision: ${d.summary}`,
      reason: input.reason,
      evidence: input.evidence,
      options,
      recommendationReason: second
        ? `${d.reasoning} The fix passes are spent, so the review can only accept the cases or stop; if nobody answers in 24 hours, it stops.`
        : `${d.reasoning} This run's autonomy (${input.autonomy}) doesn't let the arbiter do this alone.`,
    };
  }

  async resolveAnswer(
    input: EscalationInput,
    answer: { optionId?: string; text?: string },
  ): Promise<ArbiterAnswerDecision> {
    const text = answer.text?.trim() || undefined;
    const proposal = this.proposals.get(input.escalationId);
    const question = this.questions.get(input.escalationId);
    const forget = () => {
      this.proposals.delete(input.escalationId);
      this.questions.delete(input.escalationId);
    };
    const ours =
      question?.options.some((o) => o.id === answer.optionId) &&
      proposal !== undefined;

    // A review step's held-back fix pass: the proposal, with the user's words added.
    if (
      ours &&
      proposal &&
      hasStepOptions(input) &&
      stepActionOf(answer.optionId) === 'continue_as_planned'
    ) {
      forget();
      return text
        ? { ...proposal, guidance: [proposal.guidance, text].filter(Boolean).join('\n\n') }
        : proposal;
    }

    if (
      (ours || !question) &&
      answer.optionId === HELD_BACK_OPTIONS.proposal &&
      proposal
    ) {
      forget();
      return text
        ? {
            ...proposal,
            guidance: [proposal.guidance, text].filter(Boolean).join('\n\n'),
          }
        : proposal;
    }
    if ((ours || !question) && answer.optionId === HELD_BACK_OPTIONS.continue) {
      forget();
      return {
        action: 'continue_as_planned',
        summary: `Continue task ${input.engineTaskId} as planned.`,
        reasoning: 'You chose to continue as planned.',
        ...(text ? { guidance: text } : {}),
        planChanges: [],
      };
    }
    if ((ours || !question) && answer.optionId === HELD_BACK_OPTIONS.drop) {
      forget();
      const merged = new Set(
        input.tasks
          .filter((t) => t.state === 'merged')
          .map((t) => t.engineTaskId),
      );
      const ids = withDependents(input.tasks, input.engineTaskId).filter(
        (id) => !merged.has(id),
      );
      return {
        action: 'drop_tasks',
        summary: `Dropped ${ids.length === 1 ? 'task' : 'tasks'} ${ids.join(', ')}.`,
        reasoning:
          'You chose to drop this task and the tasks that depend on it.',
        planChanges: ids.map((engineTaskId) => ({
          op: 'remove' as const,
          engineTaskId,
        })),
      };
    }
    // The runner's own fallback question (options a–c) when this arbiter wrote none.
    if (
      !question &&
      answer.optionId &&
      ['a', 'b', 'c'].includes(answer.optionId)
    ) {
      return this.fallback.resolveAnswer(input, answer);
    }

    const chosen = question?.options.find((o) => o.id === answer.optionId);
    const questionText = question
      ? `${question.prompt}\n\nOptions:\n${question.options.map((o) => `- ${o.id}: ${o.label}: ${o.detail}${o.recommended ? ' (recommended)' : ''}`).join('\n')}`
      : `Task ${input.engineTaskId} stopped: ${input.reason}`;
    const answerText = [
      chosen
        ? `${chosen.label}: ${chosen.detail}`
        : answer.optionId
          ? `option ${answer.optionId}`
          : '',
      text ?? '',
    ]
      .filter(Boolean)
      .join('. ');
    const reply = await this.claude(
      AnswerReply,
      'arbiter',
      fillPrompt(loadPrompt('arbiter-answer'), {
        taskId: input.task.engineTaskId,
        taskTitle: input.task.title,
        reason: input.reason,
        taskSpec: input.task.spec || '(empty)',
        findings: listText(input.findings),
        cases: listText(input.cases),
        tasks: tasksText(input.tasks),
        question: questionText,
        answer: answerText || '(no answer)',
        prd: excerpt(input.prd),
      }),
      waiveCheck(input),
    );
    forget();
    return {
      action: reply.action,
      summary: reply.summary,
      reasoning: reply.reasoning,
      ...(reply.guidance ? { guidance: reply.guidance } : {}),
      planChanges: reply.planChanges,
    };
  }

  async assume(question: DraftQuestion): Promise<Assumption> {
    const ids = question.options.map((o) => o.id);
    const text = `${question.prompt}\n\n${question.reason}\n\nOptions:\n${question.options
      .map(
        (o) =>
          `- ${o.id}: ${o.label}: ${o.detail}${o.recommended ? ' (recommended)' : ''}`,
      )
      .join('\n')}`;
    return this.claude(
      AssumeReply,
      'arbiter',
      fillPrompt(loadPrompt('assume'), {
        question: text,
        prd: excerpt(this.opts.prd()),
      }),
      (r) =>
        ids.includes(r.optionId)
          ? null
          : `optionId must be one of: ${ids.join(', ')}`,
    );
  }
}

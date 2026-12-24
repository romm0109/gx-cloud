import type { PlanChange } from '@graph-execution-cloud/contracts';
import {
  hasStepOptions,
  isSecondReview,
  stepActionOf,
} from './review-options.js';
import {
  scenarioEscalations,
  scenarioReviewEscalations,
  type FakeScenario,
} from './scenario.js';
import type {
  Arbiter,
  ArbiterAnswerDecision,
  ArbiterVerdict,
  Assumption,
  DraftQuestion,
  EscalationInput,
} from './types.js';

/**
 * Deterministic arbiter (implementation guide §11). Follows the autonomy table (PRD 7.8):
 * under `ask` it always asks; under `decide` it always continues as planned. The scenario's
 * `escalate[].arbiter` (`"ask"` or `"decide"`) forces one or the other for that task, and
 * `reviewEscalate[].arbiter` for a review step's escalation, where `"waive"` accepts its cases.
 * A review step's question has the step's actions as option ids (`review-options.ts`), its fix
 * option naming the findings. `assume` picks a planning question's recommended option.
 */

export const FAKE_OPTIONS = [
  {
    id: 'a',
    label: 'Continue as planned',
    detail: 'The agent keeps to the spec as written.',
    recommended: true,
  },
  {
    id: 'b',
    label: 'Change the plan for this task',
    detail: 'The task’s spec gets your answer, then the agent continues.',
    recommended: false,
  },
  {
    id: 'c',
    label: 'Drop this task and its dependents',
    detail: 'They are left out of the run; the rest continues.',
    recommended: false,
  },
];

/** The task and every task that depends on it, directly or indirectly. */
export function withDependents(
  tasks: EscalationInput['tasks'],
  engineTaskId: string,
): string[] {
  const out = new Set([engineTaskId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const t of tasks) {
      if (!out.has(t.engineTaskId) && t.dependsOn.some((d) => out.has(d))) {
        out.add(t.engineTaskId);
        grew = true;
      }
    }
  }
  const ordered = tasks.map((t) => t.engineTaskId).filter((id) => out.has(id));
  return ordered.includes(engineTaskId) ? ordered : [engineTaskId, ...ordered];
}

export class FakeArbiter implements Arbiter {
  /** Invalid replies still to give (`arbiterInvalid`). */
  private invalidLeft: number;

  constructor(private readonly scenario: FakeScenario | null = null) {
    this.invalidLeft = scenario?.arbiterInvalid ?? 0;
  }

  async review(input: EscalationInput): Promise<ArbiterVerdict> {
    if (this.invalidLeft > 0) {
      this.invalidLeft--;
      // An invalid reply: a question without options.
      return {
        kind: 'ask',
        question: {
          prompt: '',
          reason: input.reason,
          evidence: input.evidence,
          options: [],
          recommendationReason: '',
        },
      };
    }
    const forced = this.forced(input);
    if (forced === 'waive') {
      const what = input.cases?.length ? input.cases : (input.findings ?? []);
      return {
        kind: 'decide',
        action: 'waive_cases',
        summary: `Accept ${what.join(', ')} as ${what.length === 1 ? 'it works' : 'they work'} now.`,
        reasoning: `The ${input.engineTaskId} step stopped on behaviour the spec doesn't describe, so it is waived rather than fixed.`,
        guidance: 'Accepted as it works now.',
        planChanges: [],
      };
    }
    const decide =
      forced === 'decide' ||
      (forced === undefined &&
        input.autonomy === 'decide');
    if (decide) {
      return {
        kind: 'decide',
        action: 'continue_as_planned',
        summary: `Continue task ${input.engineTaskId} as planned.`,
        reasoning: `The ${input.category} question doesn't change what the PRD asks for, so the agent keeps to the spec.`,
        guidance: 'Keep to the spec as written.',
        planChanges: [],
      };
    }
    if (hasStepOptions(input)) return { kind: 'ask', question: stepQuestion(input) };
    return {
      kind: 'ask',
      question: {
        prompt: `Task ${input.engineTaskId} (“${input.task.title}”) stopped: ${input.reason} How should it go on?`,
        reason: input.reason,
        evidence: input.evidence,
        options: FAKE_OPTIONS.map((o) => ({ ...o })),
        recommendationReason:
          'The spec is the best guide we have; nothing in the code contradicts it.',
      },
    };
  }

  async resolveAnswer(
    input: EscalationInput,
    answer: { optionId?: string; text?: string },
  ): Promise<ArbiterAnswerDecision> {
    const text = answer.text?.trim() || undefined;
    const step = hasStepOptions(input) ? stepActionOf(answer.optionId) : null;
    if (step === 'continue_as_planned') {
      const findings = (input.findings ?? []).join(', ');
      return {
        action: 'continue_as_planned',
        summary: `The fixer gets one more pass at ${findings}.`,
        reasoning: 'You chose one more fix pass.',
        guidance: [`Fix ${findings} as the spec describes.`, text]
          .filter(Boolean)
          .join('\n\n'),
        planChanges: [],
      };
    }
    if (step === 'waive_cases')
      return {
        action: 'waive_cases',
        summary: `Accepted ${(input.findings ?? []).join(', ')} as it works now.`,
        reasoning: 'You chose to accept how it works now.',
        guidance: text ?? 'Accepted as it works now.',
        planChanges: [],
      };
    if (step === 'stop_review')
      return {
        action: 'other',
        summary: 'Stopped the review.',
        reasoning: 'You chose to stop the review.',
        planChanges: [],
      };
    if (answer.optionId === 'b') {
      const planChanges: PlanChange[] = [
        {
          op: 'edit',
          engineTaskId: input.engineTaskId,
          spec: text ? `${input.task.spec}\n\n${text}` : input.task.spec,
        },
      ];
      return {
        action: 'adjust_plan',
        summary: `Changed the spec of task ${input.engineTaskId}.`,
        reasoning: 'You chose to change the plan for this task.',
        ...(text ? { guidance: text } : {}),
        planChanges,
      };
    }
    if (answer.optionId === 'c') {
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
          op: 'remove',
          engineTaskId,
        })),
      };
    }
    if (answer.optionId === 'a' || !answer.optionId) {
      return {
        action: 'continue_as_planned',
        summary: `Continue task ${input.engineTaskId} as planned.`,
        reasoning: answer.optionId
          ? 'You chose to continue as planned.'
          : 'You answered in your own words.',
        ...(text ? { guidance: text } : {}),
        planChanges: [],
      };
    }
    throw new Error(`Unknown option ${answer.optionId}`);
  }

  async assume(question: DraftQuestion): Promise<Assumption> {
    const option =
      question.options.find((o) => o.recommended) ?? question.options[0];
    if (!option) throw new Error('The question has no options to assume from');
    return {
      optionId: option.id,
      summary: `Assumed “${option.label}” for: ${question.prompt}`,
      reasoning:
        question.recommendationReason || 'It’s the recommended option.',
    };
  }

  /**
   * The scenario's `arbiter` for this task, matched by its 1-based position in the plan; for a
   * review step, its `reviewEscalate` item (the n-th `@review` item for review escalation n).
   */
  private forced(input: EscalationInput): 'ask' | 'decide' | 'waive' | undefined {
    if (input.engineTaskId.startsWith('@')) {
      const items = scenarioReviewEscalations(this.scenario).filter(
        (e) => e.node === input.engineTaskId,
      );
      const item =
        input.engineTaskId === '@review'
          ? items[(input.reviewEscalation ?? 1) - 1]
          : (items.find((e) =>
              e.findings.some((f) => (input.findings ?? []).includes(f)),
            ) ?? items[0]);
      return item?.arbiter;
    }
    const num =
      input.tasks.findIndex((t) => t.engineTaskId === input.engineTaskId) + 1;
    return scenarioEscalations(this.scenario).find((e) => e.task === num)
      ?.arbiter;
  }
}

/** A review step's question, with the step's actions as option ids and the findings named. */
function stepQuestion(input: EscalationInput) {
  const findings = (input.findings ?? []).join(', ') || 'the open findings';
  const second = isSecondReview(input);
  const review = input.engineTaskId === '@review';
  const options = [
    ...(second
      ? []
      : [
          {
            id: 'continue_as_planned',
            label: `Fix ${findings}`,
            detail: `The fixer gets one more pass: fix ${findings} as the spec describes.`,
            recommended: true,
          },
        ]),
    {
      id: 'waive_cases',
      label: 'Accept how it works now',
      detail: `${findings} stay as they work now; they are reported as waived, not passed.`,
      recommended: false,
    },
    ...(review
      ? [
          {
            id: 'stop_review',
            label: 'Stop the review',
            detail: 'The review ends; the PR stays a draft with the open findings named.',
            recommended: second,
          },
        ]
      : []),
  ];
  return {
    prompt: second
      ? `The fix passes are spent with ${findings} still open. Accept them as they work now, or stop the review?`
      : `${findings} are still open. Fix them, or accept how they work now?`,
    reason: input.reason,
    evidence: input.evidence,
    options,
    recommendationReason: second
      ? 'No fix pass is left, and accepting needs you, so the review stops if nobody answers.'
      : `The spec describes ${findings}, so one more fix pass is the way forward.`,
  };
}

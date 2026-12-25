import type { QuestionOption } from '@graph-execution-cloud/contracts';
import type { EscalationInput } from './types.js';

/**
 * A review step's question (`@tester`, `@review`, `@fixer` with findings) is the arbiter's own,
 * written for the case in front of it, but the engine takes only three answers there. So each
 * option's id says which one it is: the action itself, or the action, `:` and a short name when
 * several options do the same kind of thing with different guidance (`continue_as_planned:fake-api`).
 *
 * - `continue_as_planned`: one more fix pass; the option's detail tells the fixer what to change.
 * - `waive_cases`: the cases stay as they work now and are reported as waived, not passed.
 * - `stop_review`: only on `@review`; the review ends and the PR stays a draft.
 */
export const STEP_ACTIONS = [
  'continue_as_planned',
  'waive_cases',
  'stop_review',
] as const;
export type StepAction = (typeof STEP_ACTIONS)[number];

/** What a review step's option does, from its id; null for an id that isn't a step action. */
export function stepActionOf(
  optionId: string | null | undefined,
): StepAction | null {
  if (!optionId) return null;
  const action = optionId.split(':')[0];
  return (STEP_ACTIONS as readonly string[]).includes(action ?? '')
    ? (action as StepAction)
    : null;
}

/** An engine node of the review phase (`@fixer`, …): it has no task and can't be dropped. */
export const isReviewNode = (engineTaskId: string) =>
  engineTaskId.startsWith('@');

/** A review step's escalation with findings: its cases can be accepted as they work now. */
export const isWaivable = (
  input: Pick<EscalationInput, 'engineTaskId' | 'findings'>,
) => isReviewNode(input.engineTaskId) && (input.findings ?? []).length > 0;

/** The run's second `@review` escalation: the fix passes are spent, so only accept or stop. */
export const isSecondReview = (
  input: Pick<EscalationInput, 'engineTaskId' | 'reviewEscalation'>,
) => input.engineTaskId === '@review' && input.reviewEscalation === 2;

/** Whether the escalation is asked and answered with the review step's actions. */
export const hasStepOptions = (
  input: Pick<EscalationInput, 'engineTaskId' | 'findings' | 'reviewEscalation'>,
) => isWaivable(input) || isSecondReview(input);

/**
 * What is wrong with a review step question's options, or null when they fit the step: every id
 * names a step action, `stop_review` only on `@review`, no fix pass on a second `@review`, and the
 * recommended option (it applies after 24 hours) isn't an accept, which needs a person.
 */
export function stepOptionsProblem(
  input: Pick<EscalationInput, 'engineTaskId' | 'findings' | 'reviewEscalation'>,
  options: QuestionOption[],
): string | null {
  for (const o of options) {
    const action = stepActionOf(o.id);
    if (!action)
      return `option id "${o.id}" must be continue_as_planned, waive_cases or stop_review, optionally followed by ":" and a short name`;
    if (action === 'stop_review' && input.engineTaskId !== '@review')
      return 'stop_review is valid only on @review';
    if (action === 'continue_as_planned' && isSecondReview(input))
      return 'the fix passes are spent on a second @review: only waive_cases and stop_review options';
  }
  const recommended = options.find((o) => o.recommended);
  if (recommended && stepActionOf(recommended.id) === 'waive_cases')
    return 'the recommended option applies when nobody answers in 24 hours, and accepting a case needs a person: recommend a continue_as_planned or stop_review option';
  return null;
}

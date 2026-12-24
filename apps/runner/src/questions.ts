import type {
  Evidence,
  QuestionOption,
  RunnerCommand,
} from '@graph-execution-cloud/contracts';
import { redact } from '@graph-execution-cloud/shared';
import { uuidv7 } from 'uuidv7';
import type { RunnerContext } from './context.js';
import { log } from './log.js';

/**
 * Asking the user (PRD 6.6, 7.9): `askQuestion` emits `question_opened` and waits for the
 * answer the server sends back as an `answers` or `approval` command. Escalations,
 * clarify and approval questions all go through it.
 */

/** The heading under which a user's answer goes into a task's spec (a continuation's re-asked question). */
export const DECISION_HEADING = '## Decision from the user';

export type QuestionKind = 'clarify' | 'escalation' | 'approval' | 'follow_up';

export interface DraftQuestion {
  kind: QuestionKind;
  prompt: string;
  reason: string;
  evidence?: Evidence[] | null;
  /** 2 to 4 options, exactly one recommended. */
  options: QuestionOption[];
  recommendationReason: string;
}

export interface QuestionAnswer {
  questionId: string;
  optionId: string | null;
  text: string | null;
  /** The answer window ran out without an answer. */
  expired: boolean;
  /** The server applied the recommended option after the window ran out (an arbiter decision). */
  byExpiry?: boolean;
}

export interface AskOptions {
  escalationId?: string;
  parentQuestionId?: string;
  /** Engine task ids the question blocks. */
  blocks?: string[];
  /**
   * The question's id; a new one when absent. A runner started again from a pause checkpoint asks
   * the questions it was waiting on again with their ids, and the server sends it their answers.
   */
  questionId?: string;
}

interface Waiting {
  resolve(answer: QuestionAnswer): void;
}

/** Applies the answer to a question someone else opened (an escalation question). */
export type AnswerRoute = (answer: QuestionAnswer) => Promise<void>;

const waitingByCtx = new WeakMap<RunnerContext, Map<string, Waiting>>();
const routesByCtx = new WeakMap<RunnerContext, Map<string, AnswerRoute>>();
const followedUpByCtx = new WeakMap<RunnerContext, Set<string>>();

function waitingOf(ctx: RunnerContext): Map<string, Waiting> {
  let m = waitingByCtx.get(ctx);
  if (!m) waitingByCtx.set(ctx, (m = new Map()));
  return m;
}

function routesOf(ctx: RunnerContext): Map<string, AnswerRoute> {
  let m = routesByCtx.get(ctx);
  if (!m) routesByCtx.set(ctx, (m = new Map()));
  return m;
}

/**
 * Sends the answer to `questionId` to `route` instead of a waiting `askQuestion`. The
 * `answers` command is acknowledged only after the route resolves; a route that throws stays
 * registered, so the redelivered command tries it again.
 */
export function routeAnswer(
  ctx: RunnerContext,
  questionId: string,
  route: AnswerRoute,
): void {
  routesOf(ctx).set(questionId, route);
}

/** Hides the secrets in evidence. */
export function redactEvidence(
  evidence: Evidence[],
  secrets: string[],
): Evidence[] {
  const r = (s: string) => redact(s, secrets);
  return evidence.map((e): Evidence =>
    e.type === 'spec'
      ? { ...e, quote: r(e.quote) }
      : e.type === 'note'
        ? { ...e, text: r(e.text) }
        : {
            ...e,
            path: r(e.path),
            snippet: e.snippet.map((l) => ({ ...l, code: r(l.code) })),
          },
  );
}

/** The ids of the questions this runner is waiting on. */
export function waitingQuestionIds(ctx: RunnerContext): string[] {
  return [...waitingOf(ctx).keys()];
}

/** Opens a question and resolves with its answer. */
export async function askQuestion(
  ctx: RunnerContext,
  draft: DraftQuestion,
  opts: AskOptions = {},
): Promise<QuestionAnswer> {
  const questionId = opts.questionId ?? uuidv7();
  const r = (s: string) => redact(s, ctx.secrets);
  const evidence = draft.evidence
    ? redactEvidence(draft.evidence, ctx.secrets)
    : null;
  const answered = new Promise<QuestionAnswer>((resolve) => {
    waitingOf(ctx).set(questionId, { resolve });
  });
  ctx.api.emit({
    type: 'question_opened',
    questionId,
    kind: draft.kind,
    escalationId: opts.escalationId ?? null,
    parentQuestionId: opts.parentQuestionId ?? null,
    prompt: r(draft.prompt),
    reason: r(draft.reason),
    evidence,
    options: draft.options.map((o) => ({
      ...o,
      label: r(o.label),
      detail: r(o.detail),
    })),
    recommendationReason: r(draft.recommendationReason),
    blocksEngineTaskIds: opts.blocks ?? [],
  });
  // With every task blocked the runner now waits on the user, and the server pauses the sandbox.
  // (Before the tasks run, `askAndWait` reports `idle` once all its questions are open.)
  if (ctx.engine && ctx.state.engineIdle) ctx.api.emit({ type: 'idle' });
  try {
    await ctx.api.flush();
  } catch (err) {
    waitingOf(ctx).delete(questionId);
    throw err;
  }
  return answered;
}

/** Asks the one follow-up a question may get. Refuses a second follow-up for the same parent. */
export async function askFollowUp(
  ctx: RunnerContext,
  parent: { questionId: string },
  draft: Omit<DraftQuestion, 'kind'>,
): Promise<QuestionAnswer> {
  let done = followedUpByCtx.get(ctx);
  if (!done) followedUpByCtx.set(ctx, (done = new Set()));
  if (done.has(parent.questionId))
    throw new Error(`question ${parent.questionId} already has a follow-up`);
  done.add(parent.questionId);
  return askQuestion(
    ctx,
    { ...draft, kind: 'follow_up' },
    { parentQuestionId: parent.questionId },
  );
}

function deliver(ctx: RunnerContext, answer: QuestionAnswer): void {
  const waiting = waitingOf(ctx);
  const w = waiting.get(answer.questionId);
  if (!w) {
    // After a restart the promise is gone; the phase that asked asks again (planning: with the
    // same ids, and the server sends the answers again).
    log.info('answer for a question nobody waits on, ignored', {
      questionId: answer.questionId,
    });
    return;
  }
  waiting.delete(answer.questionId);
  w.resolve(answer);
}

/**
 * `answers` command: applies each answer through its route (escalation questions), or resolves
 * the `askQuestion` waiting on it. Resolves once every item was applied.
 */
export async function handleAnswers(
  ctx: RunnerContext,
  cmd: Extract<RunnerCommand, { type: 'answers' }>,
): Promise<void> {
  const routes = routesOf(ctx);
  for (const a of cmd.payload.answers) {
    const answer: QuestionAnswer = {
      questionId: a.questionId,
      optionId: a.optionId ?? null,
      text: a.text ?? null,
      expired: a.expired ?? false,
      ...(a.byExpiry ? { byExpiry: true } : {}),
    };
    const route = routes.get(a.questionId);
    if (route) {
      await route(answer);
      routes.delete(a.questionId);
    } else {
      deliver(ctx, answer);
    }
  }
}

/** `approval` command: resolves the approval question with `approve` or `feedback`. */
export async function handleApproval(
  ctx: RunnerContext,
  cmd: Extract<RunnerCommand, { type: 'approval' }>,
): Promise<void> {
  const p = cmd.payload;
  deliver(ctx, {
    questionId: p.questionId,
    optionId: p.approved ? 'approve' : 'feedback',
    text: p.feedback,
    expired: p.expired,
  });
}

/**
 * Opens the questions, then reports `idle` (nothing else can go on until they're answered)
 * and resolves with every answer, in the same order. For setup, clarify and approval questions.
 */
export async function askAndWait(
  ctx: RunnerContext,
  drafts: DraftQuestion[],
  opts: Omit<AskOptions, 'questionId'> = {},
  /** Each question's id, in the same order (new ones when absent). */
  questionIds?: string[],
): Promise<QuestionAnswer[]> {
  const pending = drafts.map((d, i) =>
    askQuestion(ctx, d, { ...opts, ...(questionIds?.[i] ? { questionId: questionIds[i] } : {}) }),
  );
  // Each `askQuestion` emits its `question_opened` before its first await, so `idle` comes after them.
  ctx.api.emit({ type: 'idle' });
  await ctx.api.flush();
  return Promise.all(pending);
}

/** The answer as text for an agent: the chosen option's label, the free text, or both. */
export function answerText(
  draft: DraftQuestion,
  answer: QuestionAnswer,
): string {
  const option = draft.options.find((o) => o.id === answer.optionId);
  const text = answer.text?.trim();
  if (option && text) return `${option.label}. ${text}`;
  if (option) return option.label;
  if (text) return text;
  // An answer with neither (an expired one): the recommended option.
  return (
    (draft.options.find((o) => o.recommended) ?? draft.options[0])?.label ?? ''
  );
}

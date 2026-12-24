import { z } from 'zod';
import { Evidence } from './evidence.js';
import { QUESTION_KINDS, QuestionOption } from './runner.js';

/** Questions as the dashboard and the coding agent see them (data model `questions`, PRD 6.6, 7.9). */

export const QUESTION_STATUSES = [
  'open',
  'answered',
  'expired',
  'withdrawn',
] as const;
export const QuestionKind = z.enum(QUESTION_KINDS);
export type QuestionKind = z.infer<typeof QuestionKind>;
export const QuestionStatus = z.enum(QUESTION_STATUSES);
export type QuestionStatus = z.infer<typeof QuestionStatus>;

export const QuestionAnswerView = z.object({
  optionId: z.string().nullable(),
  text: z.string().nullable(),
  via: z.enum(['web', 'agent']),
  at: z.string(),
});
export type QuestionAnswerView = z.infer<typeof QuestionAnswerView>;

export const QuestionView = z.object({
  id: z.string(), // q_…
  runId: z.string(), // run_…
  runTitle: z.string(),
  kind: QuestionKind,
  status: QuestionStatus,
  prompt: z.string(),
  reason: z.string(),
  evidence: z.array(Evidence).nullable(),
  options: z.array(QuestionOption),
  recommendationReason: z.string(),
  /** The escalated task's seq, for escalation questions. */
  taskSeq: z.number().nullable(),
  blocksTaskSeqs: z.array(z.number()),
  expiresAt: z.string(),
  createdAt: z.string(),
  answer: QuestionAnswerView.nullable(),
  parentQuestionId: z.string().nullable(),
  followUpId: z.string().nullable(),
  /** `APP_URL/runs/<runId>/questions/<id>` */
  url: z.string(),
});
export type QuestionView = z.infer<typeof QuestionView>;

/** The answer's fields, without the "at least one" rule (the server answers `empty_answer` for that). */
export const AnswerFields = z.object({
  optionId: z.string().max(100).optional(),
  text: z.string().trim().max(4000).optional(),
});

/** One answer: an option, free text, or both. */
export const AnswerInput = AnswerFields.refine(
  (a) => Boolean(a.optionId || a.text),
  'Choose an option or write an answer.',
);
export type AnswerInput = z.infer<typeof AnswerInput>;

export const AnswerQuestionsInput = z.object({
  runId: z.string(),
  answers: z
    .array(AnswerInput.and(z.object({ questionId: z.string() })))
    .min(1)
    .max(20),
});
export type AnswerQuestionsInput = z.infer<typeof AnswerQuestionsInput>;

export const GetQuestionResponse = z.object({
  question: QuestionView,
  run: z.object({ id: z.string(), title: z.string(), status: z.string() }),
  /** The run's open questions in order, for "Question 1 of 2". */
  openQuestionIds: z.array(z.string()),
});
export type GetQuestionResponse = z.infer<typeof GetQuestionResponse>;

export const ListRunQuestionsResponse = z.object({
  questions: z.array(QuestionView),
});
export type ListRunQuestionsResponse = z.infer<typeof ListRunQuestionsResponse>;

export const RunQuestionsFilter = z.enum(['open', 'all']);
export type RunQuestionsFilter = z.infer<typeof RunQuestionsFilter>;

export const AnswerQuestionResponse = z.object({ question: QuestionView });
export type AnswerQuestionResponse = z.infer<typeof AnswerQuestionResponse>;

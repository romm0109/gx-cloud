import type {
  AnswerQuestionResponse,
  GetQuestionResponse,
  ListRunQuestionsResponse,
  QuestionView,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { formatMinutes } from '../data/status';
import type { Question } from '../data/types';
import { NOTIFICATIONS_KEY } from './notifications';
import { apiFetch, type ApiError } from './client';
import { RUNS_KEY } from './runs';

export const QUESTIONS_KEY = ['questions'] as const;

/** One question by API id (`q_…`), with its run and the run's open question ids. */
export function useQuestion(
  apiId: string | undefined,
  opts: { enabled?: boolean; refetchInterval?: number | false } = {},
) {
  return useQuery<GetQuestionResponse, ApiError>({
    queryKey: [...QUESTIONS_KEY, apiId],
    queryFn: () =>
      apiFetch<GetQuestionResponse>(
        `/api/v1/questions/${encodeURIComponent(apiId!)}`,
      ),
    enabled: Boolean(apiId) && (opts.enabled ?? true),
    refetchInterval: opts.refetchInterval,
  });
}

/** The run's open questions, oldest first. */
export function useRunQuestions(
  runId: string | undefined,
  { enabled = true }: { enabled?: boolean } = {},
) {
  return useQuery<ListRunQuestionsResponse, ApiError>({
    queryKey: [...QUESTIONS_KEY, 'run', runId],
    queryFn: () =>
      apiFetch<ListRunQuestionsResponse>(
        `/api/v1/runs/${encodeURIComponent(runId!)}/questions?status=open`,
      ),
    enabled: Boolean(runId) && enabled,
  });
}

/** Answers one question: `{ optionId }`, `{ text }` or both. */
export function useAnswerQuestion() {
  const queryClient = useQueryClient();
  return useMutation<
    AnswerQuestionResponse,
    ApiError,
    { questionId: string; optionId?: string; text?: string }
  >({
    mutationFn: ({ questionId, ...body }) =>
      apiFetch<AnswerQuestionResponse>(
        `/api/v1/questions/${encodeURIComponent(questionId)}/answer`,
        {
          method: 'POST',
          json: body,
        },
      ),
    onSuccess: (res) => {
      queryClient.setQueryData<GetQuestionResponse>(
        [...QUESTIONS_KEY, res.question.id],
        (old) => (old ? { ...old, question: res.question } : old),
      );
      void queryClient.invalidateQueries({ queryKey: QUESTIONS_KEY });
      void queryClient.invalidateQueries({ queryKey: RUNS_KEY });
      // Answered: its "Needs you" items close and the badge drops.
      void queryClient.invalidateQueries({ queryKey: NOTIFICATIONS_KEY });
    },
  });
}

const pad = (n: number) => String(n).padStart(2, '0');
const hhmm = (iso: string) => {
  const d = new Date(iso);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
};

/** Maps the API's question to the dashboard's `Question`. */
export function toClientQuestion(
  v: QuestionView,
  now: Date = new Date(),
): Question {
  const code = (v.evidence ?? []).flatMap((e) =>
    e.type === 'code'
      ? [{ path: e.path, lines: e.lines, snippet: e.snippet }]
      : [],
  );
  const quotes = (v.evidence ?? []).flatMap((e) =>
    e.type === 'spec' ? [e.quote] : [],
  );
  const notes = (v.evidence ?? []).flatMap((e) =>
    e.type === 'note' ? [e.text] : [],
  );
  const expiresInMin = Math.max(
    0,
    Math.ceil((new Date(v.expiresAt).getTime() - now.getTime()) / 60_000),
  );
  return {
    id: v.id,
    runId: v.runId,
    taskId: v.taskSeq ?? 0,
    kind: v.kind,
    status: v.status,
    prompt: v.prompt,
    reason: v.reason,
    evidence: code.length > 0 ? code : undefined,
    quotes: quotes.length > 0 ? quotes : undefined,
    notes: notes.length > 0 ? notes : undefined,
    recommendationReason: v.recommendationReason || undefined,
    options: v.options,
    expiresInMin,
    expiresIn: formatMinutes(expiresInMin),
    expiredAt: v.status === 'expired' ? hhmm(v.expiresAt) : undefined,
    expiresAt: v.expiresAt,
    blocks: v.blocksTaskSeqs,
    answer: v.answer
      ? {
          optionId: v.answer.optionId ?? undefined,
          text: v.answer.text ?? undefined,
          by: v.answer.via === 'agent' ? 'your coding agent' : 'you',
          at: hhmm(v.answer.at),
        }
      : undefined,
    apiId: v.id,
  };
}

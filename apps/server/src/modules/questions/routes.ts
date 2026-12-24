import {
  AnswerFields,
  RunQuestionsFilter,
  type AnswerQuestionResponse,
  type GetQuestionResponse,
  type ListRunQuestionsResponse,
} from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { parse } from '../../lib/validate.js';
import {
  answerQuestions,
  getQuestionView,
  listRunQuestions,
} from './service.js';

export const questionsRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get<{ Params: { questionId: string } }>(
    '/questions/:questionId',
    async (req, reply): Promise<GetQuestionResponse> => {
      const user = await requireUser(req, reply);
      return getQuestionView(deps, user.id, req.params.questionId);
    },
  );

  app.get<{ Params: { runId: string }; Querystring: { status?: string } }>(
    '/runs/:runId/questions',
    async (req, reply): Promise<ListRunQuestionsResponse> => {
      const user = await requireUser(req, reply);
      const status = parse(RunQuestionsFilter, req.query.status ?? 'all');
      return {
        questions: await listRunQuestions(deps, user.id, req.params.runId, {
          status,
        }),
      };
    },
  );

  app.post<{ Params: { questionId: string } }>(
    '/questions/:questionId/answer',
    async (req, reply): Promise<AnswerQuestionResponse> => {
      const user = await requireUser(req, reply);
      const input = parse(AnswerFields, req.body ?? {});
      const [question] = await answerQuestions(
        deps,
        user.id,
        [{ questionId: req.params.questionId, ...input }],
        'web',
      );
      return { question: question! };
    },
  );
};

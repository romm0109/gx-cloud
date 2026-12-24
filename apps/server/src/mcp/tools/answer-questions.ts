import {
  AnswerQuestionsInput,
  type QuestionView,
} from '@graph-execution-cloud/contracts';
import { fromApiId } from '@graph-execution-cloud/shared';
import { runs } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import { AppError } from '../../lib/errors.js';
import { answerQuestions } from '../../modules/questions/service.js';
import { defineTool } from '../tool.js';

export const answerQuestionsTool = defineTool({
  name: 'answer_questions',
  description:
    'Answer one or more open questions of a gx Cloud run, by option id, free text, or both. ' +
    'To approve a task list (kind "approval"), send optionId "approve"; to ask for a new list, send the feedback as text.',
  inputSchema: AnswerQuestionsInput.shape,
  async handler(args, { deps, user }): Promise<{ answered: QuestionView[] }> {
    const notFound = () =>
      new AppError(
        404,
        'run_not_found',
        `Run ${args.runId} doesn't exist or belongs to another account.`,
      );
    let runId: string;
    try {
      runId = fromApiId('run', args.runId);
    } catch {
      throw notFound();
    }
    const [run] = await deps.db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.id, runId), eq(runs.userId, user.id)))
      .limit(1);
    if (!run) throw notFound();
    const answered = await answerQuestions(
      deps,
      user.id,
      args.answers,
      'agent',
      { runId },
    );
    return { answered };
  },
});

import {
  TranscriptLine,
  type GetTaskResponse,
  type TaskDetail,
  type TranscriptStep,
  type TranscriptStepsResponse,
} from '@graph-execution-cloud/contracts';
import { tasks } from '@graph-execution-cloud/db';
import { fromApiId, parseTranscript } from '@graph-execution-cloud/shared';
import { and, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { getOwnedRun, getRunDetail } from './service.js';

const TranscriptQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(200).default(100),
    before: z.coerce.number().int().min(0).optional(),
    from: z.coerce.number().int().min(0).optional(),
  })
  .refine((q) => q.before === undefined || q.from === undefined);

/** `from=` returns at most this many steps. */
const MAX_FROM_STEPS = 500;
const CACHE_SIZE = 50;

/** Parsed transcripts by `${transcriptRef}:${byteLength}`, least recently used first. */
const transcriptCache = new Map<string, TranscriptStep[]>();

export function clearTranscriptCache(): void {
  transcriptCache.clear();
}

const taskNotFound = () =>
  new AppError(404, 'task_not_found', "This task doesn't exist in this run.");

type Params = { runId: string; taskId: string };

/** The user's run's task row, or 404 (`run_not_found` for another user's run, `task_not_found`). */
async function ownedTask(
  deps: Deps,
  userId: string,
  { runId, taskId }: Params,
) {
  const run = await getOwnedRun(deps.db, userId, runId);
  let id: string;
  try {
    id = fromApiId('task', taskId);
  } catch {
    throw taskNotFound();
  }
  const [row] = await deps.db
    .select()
    .from(tasks)
    .where(and(eq(tasks.id, id), eq(tasks.runId, run.id)))
    .limit(1);
  if (!row) throw taskNotFound();
  return row;
}

/** The task's stored transcript lines; unreadable lines are skipped. */
function readStoredLines(body: string): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  for (const raw of body.split('\n')) {
    if (!raw.trim()) continue;
    try {
      const parsed = TranscriptLine.safeParse(JSON.parse(raw));
      if (parsed.success) lines.push(parsed.data);
    } catch {
      // A torn last line while the runner was writing: skip it.
    }
  }
  return lines;
}

function fallbackSteps(lines: TranscriptLine[]): TranscriptStep[] {
  return [
    {
      seq: 0,
      kind: 'raw',
      source: 'Coder',
      text: "Couldn't read this transcript",
      status: 'error',
      children: lines.map((l, i) => ({
        seq: i,
        kind: 'note' as const,
        source: l.source ?? 'Coder',
        text: l.text.slice(0, 300),
      })),
    },
  ];
}

export const taskRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get<{ Params: Params }>(
    '/runs/:runId/tasks/:taskId',
    async (req, reply): Promise<GetTaskResponse> => {
      const user = await requireUser(req, reply);
      const row = await ownedTask(deps, user.id, req.params);
      const detail = await getRunDetail(deps, user.id, req.params.runId);
      const view = detail.tasks.find((t) => t.id === req.params.taskId);
      if (!view) throw taskNotFound();
      const task: TaskDetail = {
        ...view,
        spec: row.spec,
        attempt: row.attempt,
        diffFiles: Array.isArray(row.diffFiles)
          ? (row.diffFiles as TaskDetail['diffFiles'])
          : [],
        hasTranscript: row.transcriptRef !== null,
      };
      return { task };
    },
  );

  app.get<{ Params: Params }>(
    '/runs/:runId/tasks/:taskId/transcript',
    async (req, reply): Promise<TranscriptStepsResponse> => {
      const user = await requireUser(req, reply);
      const row = await ownedTask(deps, user.id, req.params);
      const query = TranscriptQuery.safeParse(req.query);
      if (!query.success)
        throw new AppError(
          400,
          'invalid_query',
          'The transcript query is invalid.',
        );
      const { limit, before, from } = query.data;
      if (!row.transcriptRef) return { steps: [], total: 0 };
      const body = await deps.store.get(row.transcriptRef);
      if (!body) return { steps: [], total: 0 };

      const key = `${row.transcriptRef}:${body.byteLength}`;
      let steps = transcriptCache.get(key);
      if (steps) {
        transcriptCache.delete(key);
        transcriptCache.set(key, steps);
      } else {
        const lines = readStoredLines(body.toString('utf8'));
        try {
          steps = parseTranscript(lines);
          transcriptCache.set(key, steps);
          if (transcriptCache.size > CACHE_SIZE)
            transcriptCache.delete(transcriptCache.keys().next().value!);
        } catch (err) {
          deps.logger.error(
            {
              runId: req.params.runId,
              taskId: req.params.taskId,
              error: String(err),
            },
            'transcript parse failed',
          );
          steps = fallbackSteps(lines);
          transcriptCache.set(key, steps);
          if (transcriptCache.size > CACHE_SIZE)
            transcriptCache.delete(transcriptCache.keys().next().value!);
        }
      }

      const total = steps.length;
      let page: TranscriptStep[];
      if (from !== undefined)
        page = steps.filter((s) => s.seq >= from).slice(0, MAX_FROM_STEPS);
      else if (before !== undefined)
        page = steps.filter((s) => s.seq < before).slice(-limit);
      else page = steps.slice(-limit);
      return { steps: page, total };
    },
  );

  app.get<{ Params: Params }>(
    '/runs/:runId/tasks/:taskId/transcript/raw',
    async (req, reply) => {
      const user = await requireUser(req, reply);
      const row = await ownedTask(deps, user.id, req.params);
      const notFound = () =>
        new AppError(
          404,
          'transcript_not_found',
          'This task has no transcript yet.',
        );
      if (!row.transcriptRef) throw notFound();
      const body = await deps.store.get(row.transcriptRef);
      if (!body) throw notFound();
      const text = readStoredLines(body.toString('utf8'))
        .map((l) => `${l.text}\n`)
        .join('');
      return reply
        .header('content-type', 'text/plain; charset=utf-8')
        .header(
          'content-disposition',
          `attachment; filename="task-${row.seq}-transcript.log"`,
        )
        .send(text);
    },
  );
};

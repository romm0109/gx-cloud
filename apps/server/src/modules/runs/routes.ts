import {
  ResumeRunBody,
  RunsFilter,
  SubmitSignInCodeBody,
  type CancelRunResponse,
  type GetRunResponse,
  type ListRunsResponse,
  type SubmitSignInCodeResponse,
} from '@graph-execution-cloud/contracts';
import { slices } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { parse } from '../../lib/validate.js';
import { streamRun } from '../events/stream.js';
import { submitSignInCode } from '../sign-in/service.js';
import { cancelRun } from './cancel.js';
import { resumeRun } from './resume.js';
import { retryGitHub } from './retry-github.js';
import { deleteRun } from './delete.js';
import { getOwnedRun, getRunDetail, listRuns, runNotFound } from './service.js';
import { taskRoutes } from './task-routes.js';

/** How long the signed URL of a demo video works. */
export const DEMO_VIDEO_URL_TTL_SECONDS = 5 * 60;

export const runsRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get<{ Querystring: { filter?: string } }>(
    '/runs',
    async (req, reply): Promise<ListRunsResponse> => {
      const user = await requireUser(req, reply);
      const filter = parse(RunsFilter, req.query.filter ?? 'all');
      return { runs: await listRuns(deps, user.id, filter) };
    },
  );

  app.get<{ Params: { runId: string } }>(
    '/runs/:runId',
    async (req, reply): Promise<GetRunResponse> => {
      const user = await requireUser(req, reply);
      return { run: await getRunDetail(deps, user.id, req.params.runId) };
    },
  );

  app.delete<{ Params: { runId: string } }>(
    '/runs/:runId',
    async (req, reply) => {
      const user = await requireUser(req, reply);
      await deleteRun(deps, user.id, req.params.runId);
      return reply.code(204).send();
    },
  );

  app.post<{ Params: { runId: string } }>(
    '/runs/:runId/cancel',
    async (req, reply): Promise<CancelRunResponse> => {
      const user = await requireUser(req, reply);
      return { run: await cancelRun(deps, user.id, req.params.runId) };
    },
  );

  app.post<{ Params: { runId: string } }>(
    '/runs/:runId/resume',
    async (req, reply): Promise<CancelRunResponse> => {
      const user = await requireUser(req, reply);
      const body = parse(ResumeRunBody, req.body ?? {});
      return { run: await resumeRun(deps, user.id, req.params.runId, body) };
    },
  );

  /** **Try again** on a run held because we lost access to a repo (R4.5): 409 `repo_access_lost` while it's still lost. */
  app.post<{ Params: { runId: string } }>(
    '/runs/:runId/retry-github',
    async (req, reply): Promise<CancelRunResponse> => {
      const user = await requireUser(req, reply);
      return { run: await retryGitHub(deps, user.id, req.params.runId) };
    },
  );

  /** The dashboard's way to send the Claude sign-in code; MCP's is `submit_sign_in_code`. A Codex run takes none. Never log the body. */
  app.post<{ Params: { runId: string } }>(
    '/runs/:runId/sign-in-code',
    async (req, reply): Promise<SubmitSignInCodeResponse> => {
      const user = await requireUser(req, reply);
      const { code } = parse(SubmitSignInCodeBody, req.body);
      return submitSignInCode(deps, user.id, req.params.runId, code);
    },
  );

  /**
   * The run page's player: a short-lived signed URL of the flow's MP4 (owner only, else 404). The
   * run's demo is its only slice's (a one-slice run, R13).
   */
  app.get<{ Params: { runId: string; n: string } }>(
    '/runs/:runId/demo/videos/:n',
    async (req, reply) => {
      const user = await requireUser(req, reply);
      const run = await getOwnedRun(deps.db, user.id, req.params.runId);
      const n = /^\d{1,4}$/.test(req.params.n) ? Number(req.params.n) : -1;
      const own = await deps.db
        .select({ demo: slices.demo })
        .from(slices)
        .where(eq(slices.runId, run.id))
        .limit(2);
      const video = n >= 0 && own.length === 1 ? own[0]!.demo?.videos[n] : undefined;
      if (!video || !video.videoKey.startsWith(`runs/${run.id}/demo/`))
        throw runNotFound(req.params.runId);
      const url = await deps.store.presignGet(
        video.videoKey,
        DEMO_VIDEO_URL_TTL_SECONDS,
        { browser: true },
      );
      return reply.header('cache-control', 'no-store').redirect(url, 302);
    },
  );

  /** A slice's demo player (sliced runs): the same, for the slice's own `demo/s<seq>/` videos. */
  app.get<{ Params: { runId: string; seq: string; n: string } }>(
    '/runs/:runId/slices/:seq/demo/videos/:n',
    async (req, reply) => {
      const user = await requireUser(req, reply);
      const run = await getOwnedRun(deps.db, user.id, req.params.runId);
      const seq = /^\d{1,4}$/.test(req.params.seq) ? Number(req.params.seq) : -1;
      const n = /^\d{1,4}$/.test(req.params.n) ? Number(req.params.n) : -1;
      const [slice] =
        seq >= 0
          ? await deps.db
              .select({ demo: slices.demo })
              .from(slices)
              .where(and(eq(slices.runId, run.id), eq(slices.seq, seq)))
              .limit(1)
          : [];
      const video = n >= 0 ? slice?.demo?.videos[n] : undefined;
      if (!video || !video.videoKey.startsWith(`runs/${run.id}/demo/s${seq}/`))
        throw runNotFound(req.params.runId);
      const url = await deps.store.presignGet(
        video.videoKey,
        DEMO_VIDEO_URL_TTL_SECONDS,
        { browser: true },
      );
      return reply.header('cache-control', 'no-store').redirect(url, 302);
    },
  );

  app.get<{ Params: { runId: string }; Querystring: { after?: string } }>(
    '/runs/:runId/stream',
    (req, reply) => streamRun(deps, req, reply),
  );

  await app.register(taskRoutes, { deps });
};

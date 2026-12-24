import type { GetRunMetricsResponse } from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireApiKey, requireUser, type UserRow } from '../../lib/auth.js';
import { getRunMetrics } from './service.js';

/**
 * The run's owner: a dashboard session, or an API key (`Authorization: Bearer gx_…`), so an
 * evaluation harness can read metrics with the key it uses for MCP (eval-metrics spec §5).
 */
async function runReader(
  req: FastifyRequest,
  reply: FastifyReply,
  deps: Deps,
): Promise<UserRow> {
  const header = req.headers.authorization;
  if (typeof header === 'string' && /^Bearer\s+gx_/i.test(header))
    return (await requireApiKey(req, deps)).user;
  return requireUser(req, reply);
}

export const metricsRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  /** `GET /api/v1/runs/:runId/metrics`: the run's metrics (`RunMetrics`, schema version 1). */
  app.get<{ Params: { runId: string } }>(
    '/runs/:runId/metrics',
    async (req, reply): Promise<GetRunMetricsResponse> => {
      const user = await runReader(req, reply, deps);
      return { metrics: await getRunMetrics(deps, user.id, req.params.runId) };
    },
  );
};

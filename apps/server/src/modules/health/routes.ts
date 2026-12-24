import type { HealthResponse } from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';

export const healthRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get('/health', async (): Promise<HealthResponse> => ({
    ok: true,
    role: deps.config.ROLE,
  }));
};

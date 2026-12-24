import type { ListConnectedAppsResponse } from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { disconnectApp, listConnectedApps } from './service.js';

/** Settings › Connected apps: the user's OAuth grants (PRD "Connected apps API"). */
export const connectedAppsRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get(
    '/connected-apps',
    async (req, reply): Promise<ListConnectedAppsResponse> => {
      const user = await requireUser(req, reply);
      return {
        items: await listConnectedApps(deps.db, user.id, deps.clock.now()),
      };
    },
  );

  app.delete<{ Params: { id: string } }>(
    '/connected-apps/:id',
    async (req, reply) => {
      const user = await requireUser(req, reply);
      await disconnectApp(deps.db, user.id, req.params.id);
      return reply.status(204).send();
    },
  );
};

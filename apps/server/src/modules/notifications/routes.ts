import {
  ListNotificationsQuery,
  SetNotificationPrefBody,
  type ListNotificationsResponse,
  type NotificationPrefsDto,
} from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { parse } from '../../lib/validate.js';
import {
  getPrefs,
  listNotifications,
  markAllRead,
  markRead,
  setPref,
} from './service.js';

export const notificationsRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get(
    '/notifications',
    async (req, reply): Promise<ListNotificationsResponse> => {
      const user = await requireUser(req, reply);
      const query = parse(ListNotificationsQuery, req.query);
      return listNotifications(deps.db, user.id, query);
    },
  );

  app.post('/notifications/read-all', async (req, reply) => {
    const user = await requireUser(req, reply);
    await markAllRead(deps.db, user.id, deps.clock.now());
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>(
    '/notifications/:id/read',
    async (req, reply) => {
      const user = await requireUser(req, reply);
      await markRead(deps.db, user.id, req.params.id, deps.clock.now());
      return reply.code(204).send();
    },
  );

  app.get(
    '/settings/notifications',
    async (req, reply): Promise<NotificationPrefsDto> => {
      const user = await requireUser(req, reply);
      return getPrefs(deps.db, user.id);
    },
  );

  app.put(
    '/settings/notifications',
    async (req, reply): Promise<NotificationPrefsDto> => {
      const user = await requireUser(req, reply);
      const body = parse(SetNotificationPrefBody, req.body);
      return setPref(deps.db, user.id, body);
    },
  );
};

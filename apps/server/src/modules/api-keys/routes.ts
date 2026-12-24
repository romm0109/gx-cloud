import {
  CreateApiKeyBody,
  type CreateApiKeyResponse,
  type ListApiKeysResponse,
} from '@graph-execution-cloud/contracts';
import { fromApiId } from '@graph-execution-cloud/shared';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { parse } from '../../lib/validate.js';
import { apiKeyNotFound, createKey, listKeys, revokeKey } from './service.js';

export const apiKeysRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get('/api-keys', async (req, reply): Promise<ListApiKeysResponse> => {
    const user = await requireUser(req, reply);
    return { items: await listKeys(deps.db, user.id, deps.clock.now()) };
  });

  app.post('/api-keys', async (req, reply): Promise<CreateApiKeyResponse> => {
    const user = await requireUser(req, reply);
    const body = parse(CreateApiKeyBody, req.body);
    const created = await createKey(deps.db, user.id, body, deps.clock.now());
    void reply.status(201);
    return created;
  });

  app.delete<{ Params: { id: string } }>(
    '/api-keys/:id',
    async (req, reply) => {
      const user = await requireUser(req, reply);
      let keyId: string;
      try {
        keyId = fromApiId('key', req.params.id);
      } catch {
        throw apiKeyNotFound();
      }
      await revokeKey(deps.db, user.id, keyId);
      return reply.status(204).send();
    },
  );
};

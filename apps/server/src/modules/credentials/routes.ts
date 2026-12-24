import {
  SaveAnthropicKeyBody,
  SaveOpenAIKeyBody,
  type AnthropicCredentialDto,
  type CredentialsResponse,
  type OpenAICredentialDto,
} from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import {
  deleteAnthropicKey,
  deleteOpenAIKey,
  getCredentials,
  invalidKeyFormat,
  invalidOpenAIKeyFormat,
  saveAnthropicKey,
  saveOpenAIKey,
} from './service.js';

export const credentialsRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get('/credentials', async (req, reply): Promise<CredentialsResponse> => {
    const user = await requireUser(req, reply);
    return getCredentials(deps.db, user.id);
  });

  app.put(
    '/credentials/anthropic',
    async (req, reply): Promise<AnthropicCredentialDto> => {
      const user = await requireUser(req, reply);
      // No zod issues in the error: they would echo the key back.
      const body = SaveAnthropicKeyBody.safeParse(req.body);
      if (!body.success) throw invalidKeyFormat();
      return saveAnthropicKey(deps, user.id, body.data.apiKey);
    },
  );

  app.delete('/credentials/anthropic', async (req, reply) => {
    const user = await requireUser(req, reply);
    await deleteAnthropicKey(deps.db, user.id);
    return reply.code(204).send();
  });

  app.put(
    '/credentials/openai',
    async (req, reply): Promise<OpenAICredentialDto> => {
      const user = await requireUser(req, reply);
      // No zod issues in the error: they would echo the key back.
      const body = SaveOpenAIKeyBody.safeParse(req.body);
      if (!body.success) throw invalidOpenAIKeyFormat();
      return saveOpenAIKey(deps, user.id, body.data.apiKey);
    },
  );

  app.delete('/credentials/openai', async (req, reply) => {
    const user = await requireUser(req, reply);
    await deleteOpenAIKey(deps.db, user.id);
    return reply.code(204).send();
  });
};

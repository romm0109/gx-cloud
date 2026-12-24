import {
  DeleteAccountBody,
  type AccountSummary,
  type Me,
} from '@graph-execution-cloud/contracts';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { clearSession } from '../../lib/session.js';
import { parse } from '../../lib/validate.js';
import { deleteAccount } from './delete.js';
import { toMe } from './me.js';
import { getAccountSummary } from './summary.js';

export const accountRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get('/me', async (req, reply): Promise<Me> => {
    const user = await requireUser(req, reply, { allowUnapproved: true });
    return toMe(deps.db, user, deps.config);
  });

  app.get('/account/summary', async (req, reply): Promise<AccountSummary> => {
    const user = await requireUser(req, reply, { allowUnapproved: true });
    return getAccountSummary(deps.db, user.id);
  });

  app.delete('/account', async (req, reply) => {
    const user = await requireUser(req, reply, { allowUnapproved: true });
    const body = parse(DeleteAccountBody, req.body ?? {});
    await deleteAccount(deps, user.id, body.confirmEmail);
    clearSession(reply);
    return reply.code(204).send();
  });
};

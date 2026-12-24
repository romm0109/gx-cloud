import { oidcPayloads } from '@graph-execution-cloud/db';
import { lt } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { JobHandler } from '../../worker/jobs.js';

/** Deletes `oidc_payloads` rows whose `expires_at` has passed. */
export async function cleanupOidcPayloads(deps: Deps): Promise<number> {
  const deleted = await deps.db
    .delete(oidcPayloads)
    .where(lt(oidcPayloads.expiresAt, deps.clock.now()))
    .returning({ id: oidcPayloads.id });
  return deleted.length;
}

/** Hourly: drops expired OAuth state (codes, tokens, interactions, sessions, grants). */
export const oidcPayloadsCleanupJob: JobHandler<unknown> = async (
  _payload,
  deps,
) => {
  await cleanupOidcPayloads(deps);
};

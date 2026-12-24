import {
  LIVE_RUN_STATUSES,
  githubConnections,
  runs,
  sandboxes,
  users,
  withTx,
} from '@graph-execution-cloud/db';
import { and, eq, inArray, ne } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { endRun } from '../runs/service.js';

/**
 * Deleting the account (PRD 7.1): cancels the active run, queues the sandbox destroys and the
 * GitHub grant revocation, and deletes the user row, which cascades to everything else (the
 * `usage_ledger` too: the whole account is gone). The jobs are queued in the same transaction,
 * with payloads that don't need the deleted rows. Stored objects (`runs/<id>/`, demos included) are deleted after commit.
 */

export const confirmationMismatch = () =>
  new AppError(
    400,
    'confirmation_mismatch',
    'Type your account email exactly to confirm.',
  );

export async function deleteAccount(
  deps: Deps,
  userId: string,
  confirmEmail: string,
): Promise<void> {
  const runIds = await withTx(deps.db, async (tx) => {
    const [user] = await tx
      .select({ email: users.email })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
    if (!user) throw new AppError(401, 'unauthorized', 'Log in to continue.');
    if (confirmEmail.trim().toLowerCase() !== user.email.toLowerCase())
      throw confirmationMismatch();

    // The active runs (a run opening its PRs too).
    const liveRuns = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.userId, userId),
          inArray(runs.status, [...LIVE_RUN_STATUSES]),
        ),
      );
    for (const run of liveRuns) {
      await endRun(tx, deps, run.id, {
        status: 'cancelled',
        endReason: 'account_deleted',
      });
    }

    const owned = await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.userId, userId));
    const ids = owned.map((r) => r.id);

    if (ids.length > 0) {
      const live = await tx
        .select({
          id: sandboxes.id,
          runId: sandboxes.runId,
          generation: sandboxes.generation,
          providerId: sandboxes.providerSandboxId,
        })
        .from(sandboxes)
        .where(
          and(inArray(sandboxes.runId, ids), ne(sandboxes.status, 'destroyed')),
        );
      for (const s of live) {
        await deps.jobs.add(
          tx,
          'destroy_sandbox',
          {
            runId: s.runId,
            generation: s.generation,
            sandboxId: s.id,
            providerId: s.providerId,
            reason: 'account_deleted',
          },
          { jobKey: `destroy_sandbox:${s.runId}:${s.id}` },
        );
      }
    }

    const [conn] = await tx
      .select()
      .from(githubConnections)
      .where(eq(githubConnections.userId, userId))
      .limit(1);
    if (conn) {
      await deps.jobs.add(
        tx,
        'revoke_github',
        {
          userId,
          tokenCiphertext: conn.ciphertext.toString('base64'),
          keyVersion: conn.encryptionKeyVersion,
        },
        { jobKey: `revoke_github:${conn.id}` },
      );
    }

    await tx.delete(users).where(eq(users.id, userId));
    return ids;
  });

  for (const runId of runIds) {
    try {
      await deps.store.deletePrefix(`runs/${runId}/`);
    } catch (err) {
      deps.logger.error(
        { err, runId },
        'delete account: deleting a run’s stored objects failed',
      );
    }
  }
  deps.logger.info({ userId, runs: runIds.length }, 'account deleted');
}

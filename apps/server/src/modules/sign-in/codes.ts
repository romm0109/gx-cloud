import { signInCodes, type Db, type Tx } from '@graph-execution-cloud/db';
import { and, asc, eq, gt, lte, ne } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { SignInDelivery } from './relay.js';

/**
 * The Claude sign-in codes a user pasted that the run's runner hasn't taken yet (R4.1). Stored
 * encrypted in `sign_in_codes` so a server restart between the paste and the runner's next poll
 * loses nothing; deleted when the runner acks the code, or by `sign_in_codes_cleanup` after
 * `SIGN_IN_CODE_TTL_MS`. Never logged: no log line, error or job payload carries the code or
 * its ciphertext.
 */

export const SIGN_IN_CODE_TTL_MS = 10 * 60_000;

/** Stores a code for the run's runner. A second paste replaces the first: older rows of the run go. */
export async function storeCode(
  db: Db | Tx,
  deps: Pick<Deps, 'crypto' | 'clock'>,
  runId: string,
  deliveryId: string,
  code: string,
): Promise<void> {
  const { ciphertext, keyVersion } = deps.crypto.encrypt(code);
  const createdAt = deps.clock.now();
  await db
    .delete(signInCodes)
    .where(and(eq(signInCodes.runId, runId), ne(signInCodes.id, deliveryId)));
  await db.insert(signInCodes).values({
    id: deliveryId,
    runId,
    ciphertext,
    keyVersion,
    createdAt,
    expiresAt: new Date(createdAt.getTime() + SIGN_IN_CODE_TTL_MS),
  });
}

/** The run's unexpired codes, oldest first, decrypted. */
export async function pendingCodes(
  db: Db | Tx,
  deps: Pick<Deps, 'crypto' | 'clock'>,
  runId: string,
): Promise<SignInDelivery[]> {
  const rows = await db
    .select()
    .from(signInCodes)
    .where(
      and(
        eq(signInCodes.runId, runId),
        gt(signInCodes.expiresAt, deps.clock.now()),
      ),
    )
    .orderBy(asc(signInCodes.createdAt), asc(signInCodes.id));
  return rows.map((r) => ({
    code: deps.crypto.decrypt(r.ciphertext, r.keyVersion),
    deliveryId: r.id,
  }));
}

/** Deletes a code once the runner answered it; only within `runId`, so another run's runner can't. */
export async function deleteCode(
  db: Db | Tx,
  deliveryId: string,
  runId: string,
): Promise<void> {
  await db
    .delete(signInCodes)
    .where(and(eq(signInCodes.id, deliveryId), eq(signInCodes.runId, runId)));
}

/** Deletes the codes whose `expires_at` has passed; returns how many. */
export async function deleteExpiredCodes(db: Db | Tx, now: Date): Promise<number> {
  const deleted = await db
    .delete(signInCodes)
    .where(lte(signInCodes.expiresAt, now))
    .returning({ id: signInCodes.id });
  return deleted.length;
}

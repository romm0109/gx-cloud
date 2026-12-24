import {
  githubConnections,
  userIdentities,
  users,
  withTx,
  type Db,
  type Tx,
} from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';

/** Unlinks Google, unless it is the user's last way to log in (a password or GitHub remain). */
export async function unlinkGoogle(deps: Deps, userId: string): Promise<void> {
  await withTx(deps.db, async (tx) => {
    const [user] = await tx
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
    if (!user) throw new AppError(401, 'unauthorized', 'Log in to continue.');
    if (user.passwordHash === null) {
      const [gh] = await tx
        .select({ id: githubConnections.id })
        .from(githubConnections)
        .where(eq(githubConnections.userId, userId))
        .limit(1);
      if (!gh)
        throw new AppError(
          409,
          'last_sign_in_method',
          "Set a password or connect GitHub first, or you won't be able to log in.",
        );
    }
    await tx
      .delete(userIdentities)
      .where(
        and(
          eq(userIdentities.userId, userId),
          eq(userIdentities.provider, 'google'),
        ),
      );
  });
}

/** Throws 409 last_sign_in_method when disconnecting GitHub would leave no way to log in. */
export async function assertCanDisconnectGitHub(
  db: Db | Tx,
  userId: string,
): Promise<void> {
  const [user] = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
    .for('update');
  if (!user || user.passwordHash !== null) return;
  const [google] = await db
    .select({ id: userIdentities.id })
    .from(userIdentities)
    .where(
      and(
        eq(userIdentities.userId, userId),
        eq(userIdentities.provider, 'google'),
      ),
    )
    .limit(1);
  if (!google)
    throw new AppError(
      409,
      'last_sign_in_method',
      "Set a password or link Google first, or you won't be able to log in.",
    );
}

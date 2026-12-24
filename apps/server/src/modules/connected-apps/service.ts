import type { ConnectedAppDto } from '@graph-execution-cloud/contracts';
import { oidcPayloads, type Db, type Tx } from '@graph-execution-cloud/db';
import { and, desc, eq, gt, isNull, or, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { AppError } from '../../lib/errors.js';

/**
 * The user's connected MCP apps: `oidc-provider` grants (`oidc_payloads` rows with
 * `model = 'Grant'`), named after their registered client.
 */

const FALLBACK_NAME = 'An MCP app';

export const connectedAppNotFound = () =>
  new AppError(
    404,
    'connected_app_not_found',
    "This app isn't connected anymore.",
  );

export async function listConnectedApps(
  db: Db,
  userId: string,
  now: Date,
): Promise<ConnectedAppDto[]> {
  const grant = oidcPayloads;
  const client = alias(oidcPayloads, 'client');
  const rows = await db
    .select({
      id: grant.id,
      clientName: sql<string | null>`${client.payload}->>'client_name'`,
      clientUri: sql<string | null>`${client.payload}->>'client_uri'`,
      createdAt: grant.createdAt,
      lastUsedAt: grant.lastUsedAt,
    })
    .from(grant)
    .leftJoin(
      client,
      and(
        eq(client.model, 'Client'),
        sql`${client.id} = ${grant.payload}->>'clientId'`,
      ),
    )
    .where(
      and(
        eq(grant.model, 'Grant'),
        eq(grant.userId, userId),
        or(isNull(grant.expiresAt), gt(grant.expiresAt, now)),
      ),
    )
    .orderBy(
      desc(sql`coalesce(${grant.lastUsedAt}, ${grant.createdAt})`),
      desc(grant.id),
    );
  return rows.map((r) => ({
    id: r.id,
    clientName: r.clientName?.trim() || FALLBACK_NAME,
    clientUri: r.clientUri || null,
    connectedAt: r.createdAt.toISOString(),
    lastUsedAt: r.lastUsedAt?.toISOString() ?? null,
  }));
}

/**
 * Revokes the grant and everything issued under it (access and refresh tokens, codes), so
 * the app is stopped at once. Throws `404 connected_app_not_found` unless it's the user's.
 */
export async function disconnectApp(
  db: Db,
  userId: string,
  grantId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: oidcPayloads.id })
      .from(oidcPayloads)
      .where(
        and(
          eq(oidcPayloads.model, 'Grant'),
          eq(oidcPayloads.id, grantId),
          eq(oidcPayloads.userId, userId),
        ),
      )
      .for('update')
      .limit(1);
    if (!row) throw connectedAppNotFound();
    await tx
      .delete(oidcPayloads)
      .where(
        or(
          eq(oidcPayloads.grantId, grantId),
          and(eq(oidcPayloads.model, 'Grant'), eq(oidcPayloads.id, grantId)),
        ),
      );
  });
}

/**
 * Cuts off every connected app of the user ("log out everywhere", password reset): deletes all
 * of their OAuth state (grants, access and refresh tokens, codes, provider sessions), so each
 * app has to be approved again. Rows without `user_id` (clients) are kept.
 */
export async function disconnectAllApps(
  db: Db | Tx,
  userId: string,
): Promise<void> {
  await db.delete(oidcPayloads).where(eq(oidcPayloads.userId, userId));
}

import {
  DeletePushSubscriptionBody,
  SavePushSubscriptionBody,
  type ListPushSubscriptionsResponse,
  type PushPublicKeyResponse,
  type PushSubscriptionDto,
} from '@graph-execution-cloud/contracts';
import { pushSubscriptions } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';
import { parse } from '../../lib/validate.js';

type Row = typeof pushSubscriptions.$inferSelect;

function toDto(row: Row): PushSubscriptionDto {
  return {
    id: toApiId('psub', row.id),
    label: row.label,
    createdAt: row.createdAt.toISOString(),
    lastUsedAt: row.lastUsedAt?.toISOString() ?? null,
  };
}

/** `/api/v1/push/*`: the VAPID key and the user's browser and phone subscriptions. */
export const pushRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  app.get('/public-key', async (req, reply): Promise<PushPublicKeyResponse> => {
    await requireUser(req, reply);
    const publicKey = deps.config.VAPID_PUBLIC_KEY;
    if (!publicKey || !deps.config.VAPID_PRIVATE_KEY) {
      throw new AppError(
        503,
        'push_not_configured',
        'Web push isn’t set up on this server.',
      );
    }
    return { publicKey };
  });

  app.post('/subscriptions', async (req, reply) => {
    const user = await requireUser(req, reply);
    const parsed = SavePushSubscriptionBody.safeParse(req.body);
    if (!parsed.success) {
      throw new AppError(
        400,
        'invalid_push_subscription',
        'The browser sent an incomplete push subscription. Try turning push on again.',
        { issues: parsed.error.issues },
      );
    }
    const { endpoint, keys, label } = parsed.data;
    const now = deps.clock.now();
    // Same endpoint = same browser: refresh its keys, and move it over if another account had it.
    const [row] = await deps.db
      .insert(pushSubscriptions)
      .values({
        userId: user.id,
        endpoint,
        p256dh: keys.p256dh,
        auth: keys.auth,
        label: label || null,
        createdAt: now,
        lastUsedAt: now,
      })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: {
          userId: user.id,
          p256dh: keys.p256dh,
          auth: keys.auth,
          label: label || null,
        },
      })
      .returning();
    return reply.code(201).send(toDto(row!));
  });

  app.get(
    '/subscriptions',
    async (req, reply): Promise<ListPushSubscriptionsResponse> => {
      const user = await requireUser(req, reply);
      const rows = await deps.db
        .select()
        .from(pushSubscriptions)
        .where(eq(pushSubscriptions.userId, user.id))
        .orderBy(desc(pushSubscriptions.createdAt));
      return { items: rows.map(toDto) };
    },
  );

  app.delete('/subscriptions', async (req, reply) => {
    const user = await requireUser(req, reply);
    const { endpoint } = parse(DeletePushSubscriptionBody, req.body);
    await deps.db
      .delete(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.userId, user.id),
          eq(pushSubscriptions.endpoint, endpoint),
        ),
      );
    return reply.code(204).send();
  });
};

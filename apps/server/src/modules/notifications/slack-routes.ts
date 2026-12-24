import {
  ConnectSlackBody,
  type SlackConnectionDto,
} from '@graph-execution-cloud/contracts';
import { slackConnections } from '@graph-execution-cloud/db';
import { eq } from 'drizzle-orm';
import type { FastifyPluginAsync } from 'fastify';
import type { Deps } from '../../deps.js';
import { requireUser } from '../../lib/auth.js';
import { AppError } from '../../lib/errors.js';

export const SLACK_TEST_MESSAGE =
  "gx Cloud is connected. You'll get the notifications you turn on for Slack here.";

const invalidWebhook = () =>
  new AppError(
    400,
    'invalid_slack_webhook',
    'Paste an incoming webhook URL that starts with https://hooks.slack.com/services/.',
  );

async function getConnection(
  deps: Deps,
  userId: string,
): Promise<SlackConnectionDto> {
  const [row] = await deps.db
    .select()
    .from(slackConnections)
    .where(eq(slackConnections.userId, userId))
    .limit(1);
  if (!row) return { connected: false };
  const url = deps.crypto.decrypt(row.ciphertext, row.encryptionKeyVersion);
  return {
    connected: true,
    hint: `…${url.slice(-6)}`,
    channelName: row.channelName,
    connectedAt: row.createdAt.toISOString(),
  };
}

/** Settings › Notifications › Slack. The webhook URL is a secret: stored encrypted, never returned or logged. */
export const slackRoutes: FastifyPluginAsync<{ deps: Deps }> = async (
  app,
  { deps },
) => {
  // Off unless SLACK_ENABLED: every Slack route answers 404 slack_disabled (PRD 7.6).
  // The plugin is encapsulated, so this hook only covers the routes below.
  app.addHook('onRequest', async () => {
    if (!deps.config.SLACK_ENABLED) {
      throw new AppError(404, 'slack_disabled', 'Slack isn’t available yet.');
    }
  });

  app.get(
    '/settings/slack',
    async (req, reply): Promise<SlackConnectionDto> => {
      const user = await requireUser(req, reply);
      return getConnection(deps, user.id);
    },
  );

  app.put(
    '/settings/slack',
    async (req, reply): Promise<SlackConnectionDto> => {
      const user = await requireUser(req, reply);
      // Not `parse()`: its error would echo the issues, and the value is a secret.
      const result = ConnectSlackBody.safeParse(req.body);
      if (!result.success) throw invalidWebhook();
      const { webhookUrl } = result.data;

      try {
        await deps.slack.send(webhookUrl, SLACK_TEST_MESSAGE);
      } catch (err) {
        deps.logger.info(
          {
            userId: user.id,
            reason: (err instanceof Error ? err.message : String(err)).slice(
              0,
              200,
            ),
          },
          'slack test message failed',
        );
        throw new AppError(
          400,
          'slack_webhook_failed',
          'Slack didn’t accept a test message on this webhook. Check that the webhook still exists in Slack and try again.',
        );
      }

      const { ciphertext, keyVersion } = deps.crypto.encrypt(webhookUrl);
      const now = deps.clock.now();
      await deps.db
        .insert(slackConnections)
        .values({
          userId: user.id,
          ciphertext,
          encryptionKeyVersion: keyVersion,
          channelName: null,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: slackConnections.userId,
          set: {
            ciphertext,
            encryptionKeyVersion: keyVersion,
            channelName: null,
            createdAt: now,
            updatedAt: now,
          },
        });
      return getConnection(deps, user.id);
    },
  );

  app.delete('/settings/slack', async (req, reply) => {
    const user = await requireUser(req, reply);
    await deps.db
      .delete(slackConnections)
      .where(eq(slackConnections.userId, user.id));
    return reply.code(204).send();
  });
};

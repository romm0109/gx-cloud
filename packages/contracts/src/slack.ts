import { z } from 'zod';

/** An incoming webhook URL from Slack (PRD 7.15). Shared by the client form and the API. */
export const SLACK_WEBHOOK_RE =
  /^https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+$/;

export const ConnectSlackBody = z.object({
  webhookUrl: z.string().trim().max(500).regex(SLACK_WEBHOOK_RE),
});
export type ConnectSlackBody = z.infer<typeof ConnectSlackBody>;

/** Never holds the webhook URL. `hint` is "…" + its last 6 characters. */
export const SlackConnectionDto = z.discriminatedUnion('connected', [
  z.object({ connected: z.literal(false) }),
  z.object({
    connected: z.literal(true),
    hint: z.string(),
    channelName: z.string().nullable(),
    connectedAt: z.string(),
  }),
]);
export type SlackConnectionDto = z.infer<typeof SlackConnectionDto>;

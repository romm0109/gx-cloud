import { z } from 'zod';

/** `GET /oidc/interaction/:uid/details`: what the dashboard's Allow page shows. */
export const InteractionDetails = z.object({
  clientName: z.string(),
  clientUri: z.string().nullable(),
  redirectHost: z.string(),
  scopes: z.array(z.string()),
  email: z.string(),
});
export type InteractionDetails = z.infer<typeof InteractionDetails>;

/** `POST /oidc/interaction/:uid/confirm` and `/abort`: where to send the browser next. */
export const InteractionRedirect = z.object({ redirectTo: z.string() });
export type InteractionRedirect = z.infer<typeof InteractionRedirect>;

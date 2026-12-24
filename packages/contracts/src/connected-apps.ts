import { z } from 'zod';

/** An MCP app the user approved through OAuth (one `oidc-provider` grant). */
export const ConnectedAppDto = z.object({
  /** The library's grant id (opaque). */
  id: z.string(),
  clientName: z.string(),
  clientUri: z.string().nullable(),
  /** ISO time the grant was created. */
  connectedAt: z.string(),
  lastUsedAt: z.string().nullable(),
});
export type ConnectedAppDto = z.infer<typeof ConnectedAppDto>;

export const ListConnectedAppsResponse = z.object({
  items: z.array(ConnectedAppDto),
});
export type ListConnectedAppsResponse = z.infer<
  typeof ListConnectedAppsResponse
>;

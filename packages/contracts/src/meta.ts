import { z } from 'zod';

/** `GET /api/v1/meta` (public): the URLs a client or install command needs. */
export const MetaResponse = z.object({
  apiUrl: z.string(),
  mcpUrl: z.string(),
  skillsUrl: z.string(),
});
export type MetaResponse = z.infer<typeof MetaResponse>;

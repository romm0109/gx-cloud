import { z } from 'zod';

export const HealthResponse = z.object({
  ok: z.literal(true),
  role: z.string(),
});
export type HealthResponse = z.infer<typeof HealthResponse>;

import { z } from 'zod';
import { Provider } from './providers.js';

/** Input and output shapes of the MCP tools. Later tools add theirs here. */

export const WhoamiInput = {};

export const WhoamiOutput = z.object({
  userId: z.string(), // usr_…
  email: z.string(),
  emailVerified: z.boolean(),
  /** The provider runs use when `start_run` names none. */
  defaultProvider: Provider,
  /** Whether the user saved a valid API key for each provider (else runs sign in). */
  providers: z.object({
    claude: z.object({ hasKey: z.boolean() }),
    codex: z.object({ hasKey: z.boolean() }),
  }),
});
export type WhoamiOutput = z.infer<typeof WhoamiOutput>;


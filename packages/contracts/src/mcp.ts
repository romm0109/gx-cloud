import { z } from 'zod';
import { Provider } from './providers.js';
import { PlanLimitsView, PlanName } from './usage.js';

/** Input and output shapes of the MCP tools. Later tools add theirs here. */

export const WhoamiInput = {};

export const WhoamiOutput = z.object({
  userId: z.string(), // usr_…
  email: z.string(),
  emailVerified: z.boolean(),
  /** `free` or `internal`. */
  plan: PlanName,
  planLabel: z.string(),
  /** The hours and runs at once, e.g. "10 h of working time left · 3 runs at once (free trial)". */
  planSummary: z.string(),
  limits: PlanLimitsView,
  /** The hour balance: hours granted minus hours used. `null` for internal accounts (no balance checks). */
  hours: z
    .object({
      leftMs: z.number(),
      grantedMs: z.number(),
      usedMs: z.number(),
    })
    .nullable(),
  /** The provider runs use when `start_run` names none. */
  defaultProvider: Provider,
  /** Whether the user saved a valid API key for each provider (else runs sign in). */
  providers: z.object({
    claude: z.object({ hasKey: z.boolean() }),
    codex: z.object({ hasKey: z.boolean() }),
  }),
});
export type WhoamiOutput = z.infer<typeof WhoamiOutput>;


import { z } from 'zod';

/**
 * Evidence attached to escalations and questions: a code excerpt, a quote from the spec, or a
 * note in the agent's own words (what graph-execution reported with an escalation: findings, the
 * fixer's summary), which is not the spec.
 */
export const Evidence = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('code'),
    path: z.string(),
    lines: z.string(),
    snippet: z.array(
      z.object({
        n: z.number().int(),
        code: z.string(),
        hl: z.boolean().optional(),
      }),
    ),
  }),
  z.object({ type: z.literal('spec'), quote: z.string() }),
  z.object({ type: z.literal('note'), text: z.string() }),
]);
export type Evidence = z.infer<typeof Evidence>;

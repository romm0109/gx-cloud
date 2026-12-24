import { z } from 'zod';

/**
 * The engine's own graph of one repo's engine run (`GraphData` from `graph-execution/graph`),
 * kept loose so new engine fields, node types and statuses pass. Its own file so `runs.ts`
 * and `runner.ts` can both use it without importing each other.
 */
export const EngineGraph = z.object({
  nodes: z
    .array(
      z
        .object({ id: z.string(), title: z.string(), status: z.string() })
        .passthrough(),
    )
    .max(2000),
  edges: z
    .array(z.object({ from: z.string(), to: z.string() }).passthrough())
    .max(10000),
});
export type EngineGraph = z.infer<typeof EngineGraph>;

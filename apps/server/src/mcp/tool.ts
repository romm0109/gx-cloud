import type { z, ZodRawShape } from 'zod';
import type { Deps } from '../deps.js';
import type { McpAuth, UserRow } from '../lib/auth.js';

/** What every tool handler gets: the deps, the user that made the call and how it authenticated. */
export interface ToolContext {
  deps: Deps;
  user: UserRow;
  auth: McpAuth;
}

/**
 * One MCP tool. Add a tool with one file in `tools/` and one line in `tools/index.ts`.
 * Throw `AppError` for errors the agent should see; the server turns it into an MCP error result.
 */
export interface McpTool<S extends ZodRawShape = ZodRawShape> {
  name: string; // snake_case, e.g. 'start_run'
  description: string; // written for the coding agent: what it does and when to call it
  inputSchema: S; // zod raw shape, also used for validation
  handler(args: z.output<z.ZodObject<S>>, ctx: ToolContext): Promise<unknown>;
}

export const defineTool = <S extends ZodRawShape>(t: McpTool<S>): McpTool =>
  t as unknown as McpTool;

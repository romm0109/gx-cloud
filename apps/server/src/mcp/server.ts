import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Deps } from '../deps.js';
import { requireMcpAuth } from '../lib/auth.js';
import { AppError, errorBody, INTERNAL_ERROR_MESSAGE } from '../lib/errors.js';
import { refuseNul } from '../lib/validate.js';
import { apiBaseUrl } from '../modules/oauth/provider.js';
import type { McpTool, ToolContext } from './tool.js';
import { tools } from './tools/index.js';

/** Converts a tool's result or error into an MCP tool result ("Tool results and errors"). */
export async function runTool(
  t: McpTool,
  args: unknown,
  ctx: ToolContext,
): Promise<CallToolResult> {
  try {
    refuseNul(args);
    const result = await t.handler(args as never, ctx);
    return {
      content: [{ type: 'text', text: JSON.stringify(result ?? null) }],
      ...(result !== null &&
      typeof result === 'object' &&
      !Array.isArray(result)
        ? { structuredContent: result as Record<string, unknown> }
        : {}),
    };
  } catch (e) {
    if (e instanceof AppError) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              code: e.code,
              message: e.message,
              details: e.details,
            }),
          },
        ],
      };
    }
    ctx.deps.logger.error({ err: e, tool: t.name }, 'mcp tool failed');
    return {
      isError: true,
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            code: 'internal_error',
            message: INTERNAL_ERROR_MESSAGE,
          }),
        },
      ],
    };
  }
}

function buildServer(ctx: ToolContext): McpServer {
  const server = new McpServer({ name: 'gx-cloud', version: '1.0.0' });
  for (const t of tools) {
    server.registerTool(
      t.name,
      { description: t.description, inputSchema: t.inputSchema },
      (args: unknown) => runTool(t, args, ctx),
    );
  }
  return server;
}

/**
 * The MCP endpoint for coding agents: `POST /mcp`, Streamable HTTP, stateless (a new
 * server and transport per request, no session id), JSON responses. Auth is an API key or an
 * OAuth access token (`requireMcpAuth`).
 */
export async function registerMcp(
  app: FastifyInstance,
  deps: Deps,
): Promise<void> {
  app.post('/mcp', async (req, reply) => {
    let ctx: ToolContext;
    try {
      const { user, auth } = await requireMcpAuth(req, deps);
      ctx = { deps, user, auth };
    } catch (e) {
      if (e instanceof AppError) {
        const base = `Bearer resource_metadata="${apiBaseUrl(deps)}/.well-known/oauth-protected-resource"`;
        return reply
          .status(e.status)
          .header(
            'WWW-Authenticate',
            e.code === 'invalid_token'
              ? `${base}, error="invalid_token"`
              : base,
          )
          .send(errorBody(e.code, e.message, e.details));
      }
      throw e;
    }

    const server = buildServer(ctx);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    reply.hijack();
    try {
      await transport.handleRequest(req.raw, reply.raw, req.body);
    } catch (err) {
      req.log.error({ err }, 'mcp request failed');
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'Content-Type': 'application/json' });
        reply.raw.end(
          JSON.stringify(errorBody('internal_error', INTERNAL_ERROR_MESSAGE)),
        );
      }
    }
  });

  const notAllowed = async (_req: unknown, reply: FastifyReply) =>
    reply
      .status(405)
      .header('Allow', 'POST')
      .send(
        errorBody(
          'method_not_allowed',
          'This endpoint accepts only POST requests with MCP JSON-RPC messages.',
        ),
      );
  app.get('/mcp', notAllowed);
  app.delete('/mcp', notAllowed);
}

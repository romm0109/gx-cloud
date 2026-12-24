import { expect } from '@playwright/test';
import type { Stack } from '../stack.js';

export interface StartRunOptions {
  repos: string[];
  prd: string;
  provider?: 'claude' | 'codex';
  accessMode?: 'api_key' | 'subscription';
  taskApproval?: boolean;
  autonomy?: 'ask' | 'decide';
  slicePrs?: boolean;
  prSize?: 'bigger' | 'smaller';
  acceptLowHours?: boolean;
}

export interface McpError {
  code: string;
  message: string;
}

/**
 * Starting a run. The dashboard has no "new run" form: runs start from the user's coding agent
 * through MCP `start_run`, with the API key the user created in the dashboard. This does the
 * same as that agent; everything after the start is checked in the browser.
 */
export class NewRunPage {
  private lastError: McpError | null = null;

  constructor(
    private readonly stack: Pick<Stack, 'apiURL'>,
    private readonly apiKey: string,
  ) {}

  /** Calls an MCP tool; the tool's answer, or its error. */
  async tool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ result?: Record<string, unknown>; error?: McpError }> {
    const res = await fetch(`${this.stack.apiURL}/mcp`, {
      method: 'POST',
      headers: {
        accept: 'application/json, text/event-stream',
        'content-type': 'application/json',
        authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: Date.now(),
        method: 'tools/call',
        params: { name, arguments: args },
      }),
    });
    const body = (await res.json()) as {
      result?: { isError?: boolean; content?: Array<{ text?: string }>; structuredContent?: Record<string, unknown> };
      error?: { code: unknown; message: string };
    };
    if (body.error) return { error: { code: String(body.error.code), message: body.error.message } };
    const result = body.result;
    if (result?.isError) {
      const text = result.content?.[0]?.text ?? '';
      try {
        return { error: JSON.parse(text) as McpError };
      } catch {
        return { error: { code: 'mcp_error', message: text } };
      }
    }
    return { result: result?.structuredContent ?? {} };
  }

  /** Starts the run and returns its id (`run_…`); throws when it's refused. */
  async start(opts: StartRunOptions): Promise<string> {
    const outcome = await this.tryStart(opts);
    if (!outcome.runId) throw new Error(`start_run refused: ${outcome.error?.code} ${outcome.error?.message}`);
    return outcome.runId;
  }

  /** Starts the run, or returns why it was refused. */
  async tryStart(opts: StartRunOptions): Promise<{ runId?: string; error?: McpError }> {
    const { repos, ...rest } = opts;
    const { result, error } = await this.tool('start_run', {
      ...rest,
      repos: repos.map((fullName) => ({ fullName })),
    });
    this.lastError = error ?? null;
    if (error) return { error };
    const run = result?.run as { id?: string } | undefined;
    return { runId: run?.id };
  }

  /** The last start was refused with a message containing `text` (`active_run_limit`, `no_hours`, `low_hours`). */
  expectLimitMessage(text: string | RegExp): void {
    expect(this.lastError, 'start_run was refused').not.toBeNull();
    if (typeof text === 'string') expect(this.lastError!.message).toContain(text);
    else expect(this.lastError!.message).toMatch(text);
  }
}

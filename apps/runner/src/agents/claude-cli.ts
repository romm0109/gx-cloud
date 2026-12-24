import { redact } from '@graph-execution-cloud/shared';
import {
  AgentCliError,
  CLAUDE_ENV,
  cliEnv,
  reportUsage,
  runCliProcess,
  toolMode,
  tail,
  type CliRunOptions,
} from './cli-process.js';
import { usageOfClaudeResult } from './usage.js';

/**
 * Spawns the Claude Code CLI for our own agents, headless: `claude -p <prompt> --output-format
 * json`. It runs inside the sandbox, so Claude calls go through the gateway (`ANTHROPIC_BASE_URL`,
 * API key mode) or the run's subscription sign-in (in `HOME`). The agents call it through
 * `agent-cli.ts`, which picks Claude Code or Codex by the run's provider.
 */

/** Claude Code's flag to run tools without asking (from `claude --help`). Safe only in the sandbox, as `user`. */
export const SKIP_PERMISSIONS_FLAG = '--dangerously-skip-permissions';

/**
 * Read-only mode (smarter-slices PRD §5.1): the agent may read and search, never edit, write, run
 * a shell, reach the web or start sub-agents. `--dangerously-skip-permissions` is never passed.
 * (`--permission-mode default` is not accepted by the installed CLI, so it is not passed.)
 */
export const READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob', 'LS'];
export const DENIED_TOOLS = [
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
  'Bash',
  'WebFetch',
  'WebSearch',
  'Task',
];

/** The MCP config Claude Code runs with: no servers at all (`--strict-mcp-config` ignores every other source). */
export const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} });

/** Prompts longer than this go through stdin: Linux limits one argument to 128 KiB. */
export const MAX_PROMPT_ARG_BYTES = 64 * 1024;

export type RunClaudeOptions = CliRunOptions;

/** The CLI's `--output-format json` envelope (the fields we read). */
interface Envelope {
  type?: string;
  subtype?: string;
  is_error?: boolean;
  result?: unknown;
}

/** Runs the CLI once and returns the model's final text. */
export async function runClaude(opts: RunClaudeOptions): Promise<string> {
  const r = (s: string) => redact(s, opts.secrets ?? []);
  // Only Claude's own variables: a Claude run never passes `OPENAI_*`.
  const env = cliEnv(CLAUDE_ENV, 'OPENAI_', opts);

  const viaStdin = Buffer.byteLength(opts.prompt) > MAX_PROMPT_ARG_BYTES;
  const args = viaStdin
    ? ['-p', '--output-format', 'json']
    : ['-p', opts.prompt, '--output-format', 'json'];
  if (opts.model) args.push('--model', opts.model);
  // Sandboxes have no MCP servers (claude.ai connectors off): only an empty config counts.
  args.push('--strict-mcp-config', '--mcp-config', EMPTY_MCP_CONFIG);
  const mode = toolMode(opts);
  if (mode === 'all') args.push(SKIP_PERMISSIONS_FLAG);
  else if (mode === 'read-only') {
    args.push(
      '--allowedTools',
      READ_ONLY_TOOLS.join(','),
      '--disallowedTools',
      DENIED_TOOLS.join(','),
    );
  }

  const { code, stdout, stderr } = await runCliProcess('claude', args, {
    cwd: opts.cwd,
    env,
    timeoutMs: opts.timeoutMs,
    stdin: viaStdin ? opts.prompt : '',
    ...(opts.secrets ? { secrets: opts.secrets } : {}),
    ...(opts.processGroup ? { processGroup: true } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  let envelope: Envelope;
  try {
    envelope = JSON.parse(stdout.trim()) as Envelope;
  } catch {
    throw new AgentCliError(
      `claude exited ${code} without a JSON result: ${r(tail(stderr || stdout))}`,
    );
  }
  const usage = usageOfClaudeResult(envelope);
  reportUsage(opts, usage && { ...usage, model: usage.model ?? opts.model ?? null });
  if (
    envelope.is_error ||
    (envelope.subtype && envelope.subtype !== 'success') ||
    typeof envelope.result !== 'string'
  ) {
    const detail =
      typeof envelope.result === 'string'
        ? envelope.result
        : (envelope.subtype ?? 'no result');
    throw new AgentCliError(`claude failed (exit ${code}): ${r(tail(detail))}`);
  }
  return envelope.result;
}

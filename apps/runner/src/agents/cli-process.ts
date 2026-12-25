import { spawn } from 'node:child_process';
import { redact } from '@graph-execution-cloud/shared';
import type { AgentUsage } from './usage.js';

/**
 * What the Claude Code and Codex CLIs share: the options our agents run them with, the error they
 * reject with, the environment filter, and one process run with its timeout, abort and
 * process-group kill. `claude-cli.ts` and `codex-cli.ts` build the arguments and read the reply.
 */

export class AgentCliError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentCliError';
  }
}

export type ToolMode = 'none' | 'read-only' | 'all';

/** The tool mode `opts` asks for: an explicit `tools` wins over `allowTools`. */
export function toolMode(
  opts: Pick<CliRunOptions, 'tools' | 'allowTools'>,
): ToolMode {
  return opts.tools ?? (opts.allowTools ? 'all' : 'none');
}

export interface CliRunOptions {
  prompt: string;
  cwd: string;
  model?: string;
  timeoutMs: number;
  /** Let the agent run tools (commands, edits) without asking: the setup agent needs it. Same as `tools: 'all'` / `'none'`; `tools` wins. */
  allowTools?: boolean;
  /** `'none'`: no tools. `'read-only'`: read and search tools only. `'all'`: every tool, unprompted. */
  tools?: ToolMode;
  /** Values hidden from anything this reports (errors, logs). */
  secrets?: string[];
  /** Replaces `process.env` as the source of the inherited variables (tests). */
  env?: NodeJS.ProcessEnv;
  /** The agent user's home (`GX_AGENT_HOME`), where a subscription sign-in lives. */
  home?: string;
  /**
   * Variables added to the CLI's environment (the demo agent's test secrets), never to the
   * prompt. The inherited variables win over them, and the other provider's variables are dropped.
   */
  extraEnv?: Record<string, string>;
  /**
   * Runs the CLI in its own process group, and kills the whole group (SIGKILL) when it exits,
   * times out or `signal` aborts: nothing it started (app servers, browsers) survives it.
   */
  processGroup?: boolean;
  /** Aborting kills the CLI (its group with `processGroup`) and rejects. */
  signal?: AbortSignal;
  /**
   * Told the call's token usage when the CLI reported it, on success and on a failure that still
   * printed it (run metrics). Never throws into the call: an error in it is ignored.
   */
  onUsage?: (usage: AgentUsage) => void;
}

/** Calls `opts.onUsage` with `usage`, ignoring anything it throws: metrics never fail a call. */
export function reportUsage(
  opts: Pick<CliRunOptions, 'onUsage'>,
  usage: AgentUsage | null,
): void {
  if (!usage || !opts.onUsage) return;
  try {
    opts.onUsage(usage);
  } catch {
    // Recording usage must never fail the agent's call.
  }
}

/** The variables every agent CLI may see from the runner's environment. Never the repos' test secrets. */
const COMMON_ENV = [
  'PATH',
  'HOME',
  'LANG',
  'TERM',
  'TMPDIR',
  'HTTPS_PROXY',
  'https_proxy',
  'NO_PROXY',
  'no_proxy',
  'NODE_EXTRA_CA_CERTS',
  // The proxy settings of the package tools the agents run (toolchain/proxy-env.ts).
  'NODE_USE_ENV_PROXY',
  'YARN_HTTPS_PROXY',
  // Where the image keeps its runtimes and package managers, so the agents' commands find them.
  'JAVA_HOME',
  'COREPACK_HOME',
  'MISE_DATA_DIR',
  'MISE_CACHE_DIR',
  'CARGO_HOME',
  'RUSTUP_HOME',
] as const;

/**
 * Claude Code's allowlist. In API key mode the key is the run token; the gateway swaps it. In a
 * Claude subscription run's slice and demo sandboxes, `ANTHROPIC_AUTH_TOKEN` is the run token the
 * login relay checks: those sandboxes hold no login, so without it Claude says "Not logged in".
 */
export const CLAUDE_ENV = [
  ...COMMON_ENV,
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
] as const;

/** Codex's allowlist. In API key mode the key is the run token; the gateway swaps it. */
export const CODEX_ENV = [
  ...COMMON_ENV,
  'OPENAI_BASE_URL',
  'OPENAI_API_KEY',
] as const;

/**
 * The CLI's environment: `extraEnv` without the allowlisted names or `dropPrefix` (the other
 * provider's variables), then the allowlisted variables from `src`, then `HOME` from `home`.
 */
export function cliEnv(
  allow: readonly string[],
  dropPrefix: string,
  opts: Pick<CliRunOptions, 'env' | 'home' | 'extraEnv'>,
): NodeJS.ProcessEnv {
  const src = opts.env ?? process.env;
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(opts.extraEnv ?? {}))
    if (!allow.includes(k) && !k.startsWith(dropPrefix)) env[k] = v;
  // The operator's own variables (the server's `SANDBOX_ENV` and CA), named in `GX_PASS_ENV`.
  const passed = (src.GX_PASS_ENV ?? '')
    .split(',')
    .filter((k) => k && !k.startsWith(dropPrefix));
  for (const k of [...allow, ...passed]) if (src[k]) env[k] = src[k];
  if (opts.home) env.HOME = opts.home;
  return env;
}

export function tail(text: string, max = 2000): string {
  return text.length > max ? `…${text.slice(-max)}` : text;
}

export interface CliOutcome {
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Spawns `file args` once with `stdin` written to it, and resolves with its exit code and output.
 * It rejects with an `AgentCliError` (redacted) when it can't start, times out or is aborted.
 */
export function runCliProcess(
  file: string,
  args: string[],
  opts: Pick<
    CliRunOptions,
    'cwd' | 'timeoutMs' | 'secrets' | 'processGroup' | 'signal'
  > & {
    env: NodeJS.ProcessEnv;
    stdin: string;
    uid?: number;
    gid?: number;
  },
): Promise<CliOutcome> {
  const r = (s: string) => redact(s, opts.secrets ?? []);
  if (opts.signal?.aborted)
    return Promise.reject(
      new AgentCliError(`${file} was stopped before it started`),
    );

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let settled = false;
    const settle = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      fn();
    };

    const child = spawn(file, args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...(opts.processGroup ? { detached: true } : {}),
      ...(opts.uid !== undefined ? { uid: opts.uid } : {}),
      ...(opts.gid !== undefined ? { gid: opts.gid } : {}),
    });
    /** SIGKILL to the CLI, or to its whole process group. */
    const kill = () => {
      if (opts.processGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, 'SIGKILL');
          return;
        } catch {
          // The group is gone already, or never existed: kill the CLI itself.
        }
      }
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      kill();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    // What the CLI left running in its group (a background server) dies with it.
    if (opts.processGroup) child.on('exit', () => kill());

    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf8');
      if (stdout.length > 10_000_000) stdout = stdout.slice(-5_000_000);
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf8');
      if (stderr.length > 100_000) stderr = stderr.slice(-50_000);
    });
    child.on('error', (err) =>
      settle(() =>
        reject(new AgentCliError(`Could not start ${file}: ${r(err.message)}`)),
      ),
    );
    child.on('close', (code) => {
      settle(() => {
        if (aborted) reject(new AgentCliError(`${file} was stopped`));
        else if (timedOut)
          reject(
            new AgentCliError(
              `${file} timed out after ${Math.round(opts.timeoutMs / 1000)} s`,
            ),
          );
        else resolve({ code, stdout, stderr });
      });
    });

    child.stdin?.on('error', () => {});
    child.stdin?.end(opts.stdin);
  });
}

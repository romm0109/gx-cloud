import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { redact } from '@graph-execution-cloud/shared';
import {
  AgentCliError,
  CODEX_ENV,
  cliEnv,
  reportUsage,
  runCliProcess,
  tail,
  type CliRunOptions,
  toolMode,
} from './cli-process.js';
import { usageOfCodexOutput } from './usage.js';

/**
 * Spawns the Codex CLI for our own agents, headless: `codex exec --json … --output-last-message
 * <file> -` with the prompt on stdin. The model's final message is the file's text. It runs inside
 * the sandbox, so OpenAI calls go through the gateway (`OPENAI_BASE_URL`, API key mode, after
 * `codex login --with-api-key`) or the run's ChatGPT sign-in (in `HOME`).
 */

/** Codex's flag to run tools without asking or sandboxing (`codex exec --help`). Safe only in our sandbox, as `user`. */
export const CODEX_BYPASS_FLAG = '--dangerously-bypass-approvals-and-sandbox';

export type RunCodexOptions = CliRunOptions;

/** The `codex exec` arguments for `opts`, with the reply written to `lastMessageFile`. */
export function codexExecArgs(
  opts: Pick<RunCodexOptions, 'model' | 'allowTools' | 'tools'>,
  lastMessageFile: string,
): string[] {
  return [
    'exec',
    '--json',
    ...(toolMode(opts) === 'all'
      ? [CODEX_BYPASS_FLAG]
      : ['--sandbox', 'read-only']),
    // Our agents also run outside a git repo (the work folder, the demo folder).
    '--skip-git-repo-check',
    ...(opts.model ? ['--model', opts.model] : []),
    '--output-last-message',
    lastMessageFile,
    // The prompt comes on stdin: no argument length limit.
    '-',
  ];
}

/** Runs `codex exec` once and returns the model's final message. */
export async function runCodex(opts: RunCodexOptions): Promise<string> {
  const r = (s: string) => redact(s, opts.secrets ?? []);
  // Only Codex's own variables: a Codex run never passes `ANTHROPIC_*`.
  const env = cliEnv(CODEX_ENV, 'ANTHROPIC_', opts);
  const dir = await mkdtemp(join(tmpdir(), 'gx-codex-'));
  const file = join(dir, 'last-message.txt');
  try {
    const { code, stdout, stderr } = await runCliProcess(
      'codex',
      codexExecArgs(opts, file),
      {
        cwd: opts.cwd,
        env,
        timeoutMs: opts.timeoutMs,
        stdin: opts.prompt,
        ...(opts.secrets ? { secrets: opts.secrets } : {}),
        ...(opts.processGroup ? { processGroup: true } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      },
    );
    const usage = usageOfCodexOutput(stdout);
    reportUsage(
      opts,
      usage ? { ...usage, model: opts.model ?? null, isError: code !== 0 } : null,
    );
    if (code !== 0)
      throw new AgentCliError(
        `codex failed (exit ${code}): ${r(tail(failureText(stderr, stdout)))}`,
      );
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch {
      throw new AgentCliError(
        `codex exited 0 without writing its last message: ${r(tail(stderr.trim() || 'no output'))}`,
      );
    }
    if (!text.trim())
      throw new AgentCliError('codex exited 0 with an empty last message');
    return text;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * What a failed `codex exec` said: its stderr and its last error event. Both are kept: Codex logs
 * to stderr too, and the event alone carries the error's type and reset time
 * (`usage_limit_reached`, `resets_in_seconds`) that `classifyAiFailure` reads.
 */
export function failureText(stderr: string, stdout: string): string {
  return [stderr.trim(), lastJsonError(stdout)].filter(Boolean).join('\n') || 'no output';
}

/**
 * The last error event in `codex exec --json`'s JSONL output, if any: the whole event line when it
 * names an error object (its `type` and fields count), else its message.
 */
function lastJsonError(stdout: string): string {
  let found = '';
  for (const line of stdout.split('\n')) {
    const text = line.trim();
    if (!text.startsWith('{')) continue;
    try {
      const e = JSON.parse(text) as {
        type?: string;
        message?: unknown;
        error?: { message?: unknown };
      };
      if (e.error && typeof e.error === 'object') found = text;
      else if (e.type === 'error' && typeof e.message === 'string') found = e.message;
    } catch {
      // Not an event line.
    }
  }
  return found;
}

export interface CodexLoginOptions {
  /** Where `OPENAI_BASE_URL` and `OPENAI_API_KEY` come from (`process.env` by default). */
  env?: NodeJS.ProcessEnv;
  /** The agent user's home: where Codex keeps the login. */
  home?: string;
  /** Runs the login as the agent user. */
  user?: { uid: number; gid: number } | null;
  cwd: string;
  timeoutMs?: number;
}

/**
 * API key mode: `printenv OPENAI_API_KEY | codex login --with-api-key`, as the agent user with
 * Codex's environment. The key is the run token (the gateway swaps it), so Codex then works the
 * same whether it reads the key from its env or from its login. A failure rejects with an
 * `AgentCliError` naming Codex; the key never shows in it.
 */
export async function codexApiKeyLogin(opts: CodexLoginOptions): Promise<void> {
  const env = cliEnv(CODEX_ENV, 'ANTHROPIC_', {
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.home ? { home: opts.home } : {}),
  });
  const key = env.OPENAI_API_KEY;
  if (!key)
    throw new AgentCliError(
      'Codex couldn’t sign in with the API key: OPENAI_API_KEY isn’t set',
    );
  let outcome;
  try {
    outcome = await runCliProcess('codex', ['login', '--with-api-key'], {
      cwd: opts.cwd,
      env,
      timeoutMs: opts.timeoutMs ?? 60_000,
      stdin: `${key}\n`,
      secrets: [key],
      ...(opts.user ? { uid: opts.user.uid, gid: opts.user.gid } : {}),
    });
  } catch (err) {
    throw new AgentCliError(
      `Codex couldn’t sign in with the API key: ${redact(err instanceof Error ? err.message : String(err), [key])}`,
    );
  }
  if (outcome.code !== 0)
    throw new AgentCliError(
      `Codex couldn’t sign in with the API key (codex login exited ${outcome.code}): ${redact(tail(outcome.stderr.trim() || outcome.stdout.trim() || 'no output', 500), [key])}`,
    );
}

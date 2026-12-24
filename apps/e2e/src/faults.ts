import type { Stack, RestartOptions } from './stack.js';

/** POSTs JSON and throws on anything but 2xx, with the answer's body. */
async function post(url: string, body: unknown = {}): Promise<unknown> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`POST ${url}: ${res.status} ${text}`);
  return text ? (JSON.parse(text) as unknown) : undefined;
}

// ── the server ───────────────────────────────────────────────

/** Moves the server's clock forward (`/_gx/clock/advance`); the fakes follow it. */
export async function advanceClock(stack: Stack, ms: number): Promise<Date> {
  await post(`${stack.apiURL}/_gx/clock/advance`, { ms });
  return stack.syncClock();
}

/** Destroys every sandbox of the run and drops its pending jobs (`/_gx/kill-run`). */
export async function killRun(stack: Stack, runId: string): Promise<void> {
  await post(`${stack.apiURL}/_gx/kill-run`, { runId });
}

export interface SandboxTarget {
  job: 'main' | 'slice' | 'demo';
  /** The slice of a `slice` or `demo` sandbox. */
  sliceSeq?: number;
}

/** Kills one sandbox's runner (SIGKILL), telling the server nothing, as a crash would. */
export async function killSandbox(stack: Stack, runId: string, target: SandboxTarget): Promise<void> {
  await post(`${stack.apiURL}/_gx/kill-sandbox`, { runId, ...target });
}

/** Stops one sandbox's runner (SIGSTOP): alive but silent, as a hang would be. */
export async function hangSandbox(stack: Stack, runId: string, target: SandboxTarget): Promise<void> {
  await post(`${stack.apiURL}/_gx/hang-sandbox`, { runId, ...target });
}

/** A hard kill of the server (SIGKILL), then a new one: a crash rather than a deploy. */
export function killServer(stack: Stack, opts: Omit<RestartOptions, 'signal'> = {}): Promise<void> {
  return stack.restart({ ...opts, signal: 'SIGKILL' });
}

// ── fake GitHub ──────────────────────────────────────────────

/** Every token issued so far answers 401 from now on (the user must reconnect). */
export async function revokeTokens(stack: Stack): Promise<void> {
  await post(`${stack.github.url}/_gx/revoke-tokens`);
}

/** The next `count` pushes answer `status` (429 or 5xx). */
export async function failPushes(stack: Stack, count: number, status: number): Promise<void> {
  await post(`${stack.github.url}/_gx/fail-pushes`, { count, status });
}

/** A commit by someone else on the branch; returns its sha. */
export async function pushCommit(
  stack: Stack,
  input: { repo: string; branch: string; message?: string },
): Promise<string> {
  const { sha } = (await post(`${stack.github.url}/_gx/push-commit`, input)) as { sha: string };
  return sha;
}

/** The repo is gone: git and the API answer 404 until `restoreRepo`. */
export async function deleteRepo(stack: Stack, fullName: string): Promise<void> {
  await post(`${stack.github.url}/_gx/delete-repo`, { fullName });
}

/** Nobody can push to the repo (403, `permissions.push: false`) until `restoreRepo`. */
export async function removePushAccess(stack: Stack, fullName: string): Promise<void> {
  await post(`${stack.github.url}/_gx/remove-push-access`, { fullName });
}

/** Undoes `deleteRepo` and `removePushAccess`. */
export async function restoreRepo(stack: Stack, fullName: string): Promise<void> {
  await post(`${stack.github.url}/_gx/restore-repo`, { fullName });
  await post(`${stack.github.url}/_gx/remove-push-access`, { fullName, restore: true });
}

/** Every REST API call answers `status` (5xx) until `untilMs` (epoch ms on the test clock, `stack.now()`). */
export async function failApi(stack: Stack, input: { status: number; untilMs: number }): Promise<void> {
  await post(`${stack.github.url}/_gx/fail-api`, input);
}

/**
 * `true`: fake GitHub holds every PR creation with no answer (the caller waits, as on a hung
 * connection) until `holdPullRequests(stack, false)`.
 */
export async function holdPullRequests(stack: Stack, hold: boolean): Promise<void> {
  await post(`${stack.github.url}/_gx/hold-pulls`, { hold });
}

// ── fake AI providers ────────────────────────────────────────

export interface AiFailure {
  /** 429 (out of usage), 529 (overloaded) or 503. */
  status: 429 | 529 | 503;
  /** Epoch ms on the test clock (`stack.now()`) until which every call fails. */
  untilMs: number;
  /** Epoch ms when the limit resets, sent as the provider's reset headers. */
  resetAt?: number;
  message?: string;
}

/** Every call to that fake provider fails with `status` until `untilMs` (`/_gx/fail`). */
export async function failAi(
  stack: Stack,
  provider: 'anthropic' | 'openai',
  failure: AiFailure,
): Promise<void> {
  const origin = new URL(provider === 'anthropic' ? stack.anthropic.url : stack.openai.url).origin;
  await post(`${origin}/_gx/fail`, failure);
}

/** Runs one watchdog round now (`/_gx/watchdog`): deadlines, sandboxes, steps and due publish retries. */
export async function runWatchdog(stack: Stack): Promise<void> {
  await post(`${stack.apiURL}/_gx/watchdog`);
}

import {
  PROVIDER_LABELS,
  type RunnerCommand,
  type SignInCodeAck,
} from '@graph-execution-cloud/contracts';
import { chown, mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { redact } from '@graph-execution-cloud/shared';
import type { RunnerContext } from '../context.js';
import { log } from '../log.js';
import { ClaudeCodeSignIn, resolveAgentUser } from './sign-in/claude-code.js';
import { CodexSignIn } from './sign-in/codex.js';
import { FakeSignIn } from './sign-in/fake.js';
import { AgentCliError } from '../agents/agent-cli.js';
import { codexApiKeyLogin } from '../agents/codex-cli.js';
import { agentToken } from '../env.js';
import { progress } from '../progress.js';
import {
  agentHome,
  claudeCredentialsFile,
  isRelayHost,
  startRelay,
} from '../relay/tunnel.js';

/**
 * Subscription mode (PRD 6.3, 7.3): the provider CLI's own sign-in, right after hello and before
 * the clone.
 * - Claude: the runner reports the sign-in link, waits for the code the user gives their coding
 *   agent (a `sign_in_code` command; the server keeps it encrypted only until the ack), and acknowledges whether Claude accepted it.
 *   The code never goes into an event, a log line or an error message.
 * - Codex: a device sign-in. The runner reports the link and the user code, and waits for the
 *   CLI to say the user signed in; it takes no code. A failed or expired sign-in starts again
 *   with a new link and code, with no cap: the server's 30-minute deadline ends the run.
 */

export type SignInResult = { ok: true } | { ok: false; message: string };

/** A sign-in link; a device sign-in also has the code the user enters on the link's page. */
export interface SignInLink {
  url: string;
  userCode?: string;
}

/** A sign-in has `submit` (it takes the user's code) or `wait` (a device sign-in, which takes none). */
export interface SignInFlow {
  /** Starts (or restarts) the sign-in and resolves with its link. */
  start(): Promise<SignInLink>;
  /** A code sign-in: checks the user's code. */
  submit?(code: string): Promise<SignInResult>;
  /** A device sign-in: resolves once it ended, ok when the user signed in. */
  wait?(): Promise<SignInResult>;
  /** Stops whatever the sign-in still runs. */
  close?(): void;
}

/** How long a device sign-in that failed to start waits before it starts again. */
export const DEVICE_RESTART_DELAY_MS = 3_000;

export const NO_CODE_MESSAGE = "This run doesn't take a sign-in code.";

interface PendingCode {
  code: string;
  respond(result: SignInCodeAck): void;
}

interface SignInState {
  /** True while `runSignIn` takes codes. */
  active: boolean;
  queue: PendingCode[];
  wake: (() => void) | null;
  /** Delivery ids already handled: a code delivered twice is used once. */
  seen: Set<string>;
}

const states = new WeakMap<RunnerContext, SignInState>();

function stateOf(ctx: RunnerContext): SignInState {
  let s = states.get(ctx);
  if (!s)
    states.set(
      ctx,
      (s = { active: false, queue: [], wake: null, seen: new Set() }),
    );
  return s;
}

function nextCode(state: SignInState): Promise<PendingCode> {
  return new Promise((resolve) => {
    const take = () => {
      const item = state.queue.shift();
      if (!item) return false;
      state.wake = null;
      resolve(item);
      return true;
    };
    if (!take()) state.wake = () => void take();
  });
}

/** Without a code in it, for the ack. */
const safeMessage = (message: string, code: string) =>
  redact(message, [code.trim(), code]).slice(0, 500);

/** The `sign_in_code` command: hands the code to the waiting sign-in and acks with Claude's answer. */
export async function handleSignInCode(
  ctx: RunnerContext,
  cmd: Extract<RunnerCommand, { type: 'sign_in_code' }>,
): Promise<void> {
  const state = stateOf(ctx);
  if (state.seen.has(cmd.id)) return;
  state.seen.add(cmd.id);
  if (ctx.config.provider === 'codex') {
    // A Codex sign-in is a device sign-in: the user enters the code on OpenAI's page.
    await ctx.api.ackSignIn(cmd.id, { ok: false, message: NO_CODE_MESSAGE });
    return;
  }
  if (!state.active) {
    await ctx.api.ackSignIn(cmd.id, {
      ok: false,
      message: "This run isn't waiting for a sign-in code.",
    });
    return;
  }
  const result = await new Promise<SignInCodeAck>((respond) => {
    state.queue.push({ code: cmd.payload.code, respond });
    state.wake?.();
  });
  await ctx.api.ackSignIn(cmd.id, result);
}

const label = (ctx: RunnerContext) => PROVIDER_LABELS[ctx.config.provider];

async function reportLink(ctx: RunnerContext, flow: SignInFlow): Promise<void> {
  const { url, userCode } = await flow.start();
  ctx.api.emit(
    userCode
      ? { type: 'sign_in_url', url, userCode }
      : { type: 'sign_in_url', url },
  );
  // The user waits on this link (PRD §9: within 60 s): send it now.
  await ctx.api.flush();
  log.info('sign-in link reported');
  progress(ctx, `Waiting for you to sign in to ${label(ctx)}`);
}

async function signedIn(ctx: RunnerContext): Promise<void> {
  ctx.api.emit({ type: 'signed_in' });
  await ctx.api.flush();
  log.info(`signed in to ${label(ctx)}`);
  progress(ctx, `Signed in to ${label(ctx)}`);
}

/** A device sign-in: reports each link and code, and starts again until the user signed in. */
async function runDeviceSignIn(
  ctx: RunnerContext,
  flow: SignInFlow,
  wait: () => Promise<SignInResult>,
  restartDelayMs: number,
): Promise<void> {
  for (;;) {
    try {
      await reportLink(ctx, flow);
    } catch (err) {
      log.warn(`${label(ctx)}'s sign-in didn't start, starting it again`, {
        error: err instanceof Error ? err.message : String(err),
      });
      await new Promise((r) => setTimeout(r, restartDelayMs));
      continue;
    }
    const result = await wait();
    if (result.ok) return signedIn(ctx);
    log.info(
      `${label(ctx)}'s sign-in ended without a sign-in, starting it again`,
      {
        reason: result.message,
      },
    );
  }
}

/**
 * Signs in when the run uses a subscription: returns once Claude accepted a code, or once the
 * user finished Codex's device sign-in.
 */
export async function runSignIn(
  ctx: RunnerContext,
  flow: SignInFlow,
  opts: { restartDelayMs?: number } = {},
): Promise<void> {
  if (ctx.config.accessMode !== 'subscription') return;
  if (flow.wait) {
    try {
      await runDeviceSignIn(
        ctx,
        flow,
        flow.wait.bind(flow),
        opts.restartDelayMs ?? DEVICE_RESTART_DELAY_MS,
      );
    } finally {
      flow.close?.();
    }
    return;
  }
  if (!flow.submit) throw new Error('A sign-in takes a code or waits');
  const submit = flow.submit.bind(flow);
  const state = stateOf(ctx);
  state.active = true;
  try {
    await reportLink(ctx, flow);
    for (;;) {
      const pending = await nextCode(state);
      let result: SignInResult;
      try {
        result = await submit(pending.code);
      } catch (err) {
        result = {
          ok: false,
          message: safeMessage(
            err instanceof Error ? err.message : String(err),
            pending.code,
          ),
        };
      }
      if (result.ok) {
        state.active = false;
        await signedIn(ctx);
        pending.respond({ ok: true });
        return;
      }
      log.info('Claude rejected the sign-in code, starting the sign-in again');
      pending.respond({
        ok: false,
        message: safeMessage(result.message, pending.code),
      });
      await reportLink(ctx, flow);
    }
  } finally {
    state.active = false;
    for (const p of state.queue.splice(0))
      p.respond({
        ok: false,
        message: "This run isn't waiting for a sign-in code.",
      });
    flow.close?.();
  }
}

/** The sign-in for this runner: `FakeSignIn` with `ENGINE=fake`, else the provider CLI's own. */
export function createSignInFlow(ctx: RunnerContext): SignInFlow {
  const provider = ctx.config.provider;
  if (ctx.env.ENGINE === 'fake')
    return new FakeSignIn(ctx.config.runId, {
      provider,
      ...(provider === 'claude'
        ? { credentialsFile: claudeCredentialsFile(agentHome(ctx.env)) }
        : {}),
      ...(ctx.env.FAKE_SIGN_IN_DIR
        ? { doneDir: ctx.env.FAKE_SIGN_IN_DIR }
        : {}),
    });
  const agentUser = ctx.env.GX_AGENT_USER
    ? resolveAgentUser(ctx.env.GX_AGENT_USER, ctx.env.GX_AGENT_HOME)
    : null;
  if (provider === 'codex')
    return new CodexSignIn({ cwd: ctx.workdir, agentUser });
  return new ClaudeCodeSignIn({ cwd: ctx.workdir, agentUser });
}

/**
 * A Codex run in API key mode, before the first agent: `OPENAI_BASE_URL` (the gateway's `/openai`
 * route) and `OPENAI_API_KEY` (the run token, which the gateway swaps for the user's key) go into
 * `env` (the runner's own, which the agents and the engine inherit), then the agent user runs
 * `printenv OPENAI_API_KEY | codex login --with-api-key` once, so Codex works the same whether it
 * reads the key from its env or from its login. A failed login fails the run. Only with
 * `ENGINE=real`: the fake agents and engine run no CLI.
 */
export async function prepareCodexApiKey(
  ctx: RunnerContext,
  env: NodeJS.ProcessEnv = process.env,
  login: typeof codexApiKeyLogin = codexApiKeyLogin,
): Promise<void> {
  if (ctx.env.ENGINE !== 'real') return;
  if (ctx.config.provider !== 'codex' || ctx.config.accessMode !== 'api_key')
    return;
  const baseUrl = ctx.config.gateway.openaiBaseUrl;
  if (!baseUrl)
    throw new AgentCliError(
      'Codex can’t run in API key mode: the run has no OpenAI gateway URL',
    );
  env.OPENAI_BASE_URL = baseUrl;
  env.OPENAI_API_KEY = agentToken(ctx.env);
  const agentUser = ctx.env.GX_AGENT_USER
    ? resolveAgentUser(ctx.env.GX_AGENT_USER, ctx.env.GX_AGENT_HOME)
    : null;
  const home = ctx.env.GX_AGENT_HOME ?? agentUser?.home;
  await login({
    env,
    cwd: ctx.workdir,
    ...(home ? { home } : {}),
    user: agentUser,
  });
  log.info('Codex logged in with the run’s API key');
}

/** One year: the stored login is long-lived (`claude setup-token`); Claude Code must not try to refresh it. */
const STORED_LOGIN_TTL_MS = 365 * 24 * 3600_000;

/**
 * Local development (`GX_CLAUDE_OAUTH_TOKEN`, from the server's `CLAUDE_CODE_OAUTH_TOKEN`): writes
 * the stored Claude login where Claude Code keeps its own (`<agent home>/.claude/.credentials.json`,
 * mode 600, owned by the agent user), so the agents, the login relay and the AI probe use it as
 * they would a sign-in. Returns whether it did; then the run skips the sign-in.
 */
export async function useStoredLogin(
  ctx: RunnerContext,
  fs: {
    mkdir: typeof mkdir;
    writeFile: typeof writeFile;
    chown: typeof chown;
  } = { mkdir, writeFile, chown },
  now: () => number = Date.now,
): Promise<boolean> {
  const token = ctx.env.GX_CLAUDE_OAUTH_TOKEN;
  if (!token) return false;
  if (ctx.config.provider !== 'claude' || ctx.config.accessMode !== 'subscription') return false;
  const file = claudeCredentialsFile(agentHome(ctx.env));
  const agentUser = ctx.env.GX_AGENT_USER
    ? resolveAgentUser(ctx.env.GX_AGENT_USER, ctx.env.GX_AGENT_HOME)
    : null;
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(
    file,
    JSON.stringify({
      claudeAiOauth: {
        accessToken: token,
        refreshToken: null,
        expiresAt: now() + STORED_LOGIN_TTL_MS,
        scopes: ['user:inference', 'user:profile', 'user:sessions:claude_code'],
      },
    }),
    { mode: 0o600 },
  );
  if (agentUser) {
    await fs.chown(dirname(file), agentUser.uid, agentUser.gid);
    await fs.chown(file, agentUser.uid, agentUser.gid);
  }
  log.info('Using the stored Claude login: no sign-in needed');
  return true;
}

/** The run's provider access before the first agent: Codex's API key login, or the subscription sign-in. */
export async function signInPhase(ctx: RunnerContext): Promise<void> {
  // A cancelled run only publishes its merged work: no agent is needed.
  if (ctx.config.cancelRequested) return;
  await prepareCodexApiKey(ctx);
  if (!(await useStoredLogin(ctx))) await runSignIn(ctx, createSignInFlow(ctx));
  // Signed in to Claude: the main sandbox relays the login to the slice and demo sandboxes (R6).
  if (isRelayHost(ctx)) startRelay(ctx);
}

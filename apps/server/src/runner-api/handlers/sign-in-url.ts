import {
  PROVIDER_LABELS,
  type Provider,
} from '@graph-execution-cloud/contracts';
import { runs } from '@graph-execution-cloud/db';
import { toApiId } from '@graph-execution-cloud/shared';
import { and, eq, sql } from 'drizzle-orm';
import { SIGN_IN_WINDOW_MS } from '../../modules/deadlines/sign-in.js';
import { appendRunEvent } from '../../modules/events/service.js';
import { notify } from '../../modules/notifications/service.js';
import { appendProgress } from '../../modules/runs/service.js';
import type { EventHandler } from './index.js';

/** The Activity line for a sign-in link the server refused. */
export const LINK_REFUSED_PROGRESS =
  "The sign-in link couldn't be shown (it pointed to an unexpected address)";

/** The hosts a Claude sign-in link may point to. */
export const SIGN_IN_HOSTS = new Set([
  'claude.ai',
  'claude.com',
  'console.anthropic.com',
  'anthropic.com',
]);

/** The hosts a Codex device sign-in link may point to. */
export const CODEX_SIGN_IN_HOSTS = new Set(['auth.openai.com']);

/** A Codex device code, e.g. `ABCD-1234`. */
export const CODEX_USER_CODE_RE = /^[A-Z0-9]{4}-[A-Z0-9]{4,5}$/;

const HOSTS: Record<Provider, Set<string>> = {
  claude: SIGN_IN_HOSTS,
  codex: CODEX_SIGN_IN_HOSTS,
};

/** Whether `url` is an `https://` link on one of the provider's sign-in hosts. */
export function isSignInUrl(
  url: string,
  provider: Provider = 'claude',
): boolean {
  try {
    const u = new URL(url);
    return (
      u.protocol === 'https:' &&
      HOSTS[provider].has(u.hostname) &&
      !u.username &&
      !u.password &&
      !u.port
    );
  } catch {
    return false;
  }
}

/**
 * The sign-in link for a subscription run (PRD 6.3): Claude Code's, or Codex's device link with
 * its user code. Saved on the run for `get_run_status` and the run page (each new link and code
 * replaces the last), and the user is told once per sandbox generation.
 */
export const signInUrl: EventHandler<'sign_in_url'> = async (ctx, event) => {
  const { tx, deps, run, sandbox } = ctx;
  const provider = run.provider;
  const label = PROVIDER_LABELS[provider];
  // A refused link no longer looks like a silent wait (run-retry PRD §7.11).
  const refused = async () => {
    if (run.status === 'signing_in')
      await appendProgress(tx, run.id, LINK_REFUSED_PROGRESS);
  };
  if (!isSignInUrl(event.url, provider)) {
    deps.logger.warn(
      { runId: run.id, provider },
      `sign_in_url ignored: not an https link on a ${label} sign-in host`,
    );
    await refused();
    return;
  }
  // Only a Codex device sign-in has a user code.
  const userCode =
    provider === 'codex' &&
    event.userCode &&
    CODEX_USER_CODE_RE.test(event.userCode)
      ? event.userCode
      : null;
  if (provider === 'codex' && !userCode) {
    deps.logger.warn(
      { runId: run.id },
      'sign_in_url ignored: a Codex sign-in link without a valid user code',
    );
    await refused();
    return;
  }
  const now = deps.clock.now();
  // Only the first accepted link starts the 30-minute window; a new link doesn't move it.
  const windowEnd = new Date(now.getTime() + SIGN_IN_WINDOW_MS).toISOString();
  const updated = await tx
    .update(runs)
    .set({
      signInUrl: event.url,
      signInUserCode: userCode,
      signInExpiresAt: sql`coalesce(${runs.signInExpiresAt}, ${windowEnd}::timestamptz)`,
      updatedAt: now,
    })
    .where(and(eq(runs.id, run.id), eq(runs.status, 'signing_in')))
    .returning({ id: runs.id, signInExpiresAt: runs.signInExpiresAt });
  if (updated.length === 0) {
    deps.logger.info(
      { runId: run.id },
      'sign_in_url ignored: the run isn’t signing in',
    );
    return;
  }
  ctx.run = {
    ...ctx.run,
    signInUrl: event.url,
    signInUserCode: userCode,
    signInExpiresAt: updated[0]!.signInExpiresAt,
  };
  deps.logger.info(
    {
      runId: run.id,
      sandboxId: sandbox.id,
      generation: sandbox.generation,
      signInExpiresAt: updated[0]!.signInExpiresAt?.toISOString() ?? null,
    },
    'sign-in started',
  );
  await appendRunEvent(tx, {
    runId: run.id,
    type: 'run.sign_in_url',
    data: userCode ? { url: event.url, userCode } : { url: event.url },
  });
  const apiId = toApiId('run', run.id);
  await notify(tx, deps, {
    userId: run.userId,
    kind: 'sign_in_needed',
    runId: run.id,
    dedupeKey: `sign_in_needed:${run.id}:${sandbox.generation}`,
    text: userCode
      ? `${run.title}: sign in to Codex with your ChatGPT account and enter the code ${userCode} to start the run.`
      : `${run.title}: sign in to your ${label} subscription to start the run.`,
    href: `/runs/${apiId}`,
  });
};

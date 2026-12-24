import { randomUUID } from 'node:crypto';
import {
  PROVIDER_LABELS,
  type Provider,
} from '@graph-execution-cloud/contracts';
import { runs } from '@graph-execution-cloud/db';
import { and, eq } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import { AppError } from '../../lib/errors.js';
import { getOwnedRun } from '../runs/service.js';
import { storeCode } from './codes.js';

/**
 * `submit_sign_in_code` (PRD 7.4): passes the user's Claude sign-in code to the run's runner
 * and waits for Claude Code's answer. A Codex run signs in with a device code the user enters
 * on OpenAI's page: it takes no code (`no_code_needed`). The code is never logged (PRD §8.3): it is
 * stored encrypted in `sign_in_codes` (R4.1), deleted when the runner takes it, or after 10 minutes,
 * and a Postgres `NOTIFY` wakes the API instance holding the runner's poll.
 */

/** How long the MCP call waits for the runner's answer. */
export const SIGN_IN_ACK_TIMEOUT_MS = 15_000;

export const runNotSigningIn = () =>
  new AppError(
    409,
    'run_not_signing_in',
    "This run isn't waiting for a sign-in. Check its status with get_run_status.",
  );
export const signInNotDelivered = () =>
  new AppError(
    503,
    'sign_in_not_delivered',
    "The run didn't receive the code. Try submitting it again.",
  );
export const signInCodeRejected = (provider: Provider = 'claude') =>
  new AppError(
    422,
    'sign_in_code_rejected',
    `${PROVIDER_LABELS[provider]} rejected the code. Open the new sign-in link from get_run_status and try again.`,
  );
export const noCodeNeeded = () =>
  new AppError(
    400,
    'no_code_needed',
    'This run signs in to Codex in the browser: open the link and enter the code shown there. There is nothing to send back.',
  );

export async function submitSignInCode(
  deps: Pick<Deps, 'db' | 'signInRelay' | 'crypto' | 'clock'>,
  userId: string,
  runApiId: string,
  code: string,
  opts: { timeoutMs?: number } = {},
): Promise<{ ok: true; message: string }> {
  const run = await getOwnedRun(deps.db, userId, runApiId);
  if (run.provider === 'codex' && run.accessMode === 'subscription')
    throw noCodeNeeded();
  if (run.status !== 'signing_in') throw runNotSigningIn();

  const deliveryId = randomUUID();
  // Stored first: a restart before the runner's next poll loses nothing. On a timeout the row
  // stays for that poll (until the runner acks it, or `sign_in_codes_cleanup` after 10 minutes).
  await storeCode(deps.db, deps, run.id, deliveryId, code.trim());
  // Listen for the answer before the code goes out, so a fast answer isn't missed.
  await deps.signInRelay.ready();
  const acked = deps.signInRelay.waitForAck(
    run.id,
    deliveryId,
    opts.timeoutMs ?? SIGN_IN_ACK_TIMEOUT_MS,
  );
  await deps.signInRelay.publish(run.id, deliveryId);
  const result = await acked;

  if (!result) throw signInNotDelivered();
  if (!result.ok) {
    // That link is spent: hide it until the runner reports the new one.
    if (run.signInUrl) {
      await deps.db
        .update(runs)
        .set({ signInUrl: null, signInUserCode: null })
        .where(
          and(
            eq(runs.id, run.id),
            eq(runs.status, 'signing_in'),
            eq(runs.signInUrl, run.signInUrl),
          ),
        );
    }
    throw signInCodeRejected(run.provider);
  }
  return { ok: true, message: 'Signed in. The run is starting.' };
}

import type { Approval } from '@graph-execution-cloud/contracts';
import type { Config } from '../config.js';
import { AppError } from './errors.js';

/**
 * Invite-only sign-up. While `SIGNUP_APPROVAL_EMAIL` is set, a new account starts `pending` and
 * waits for the owner; unset, sign-ups start `approved` and `pending` accounts count as approved.
 */

type ApprovalConfig = Pick<Config, 'SIGNUP_APPROVAL_EMAIL' | 'SIGNUP_ALLOWLIST'>;

export const approvalRequired = (config: ApprovalConfig): boolean =>
  Boolean(config.SIGNUP_APPROVAL_EMAIL);

/** Whether `email` matches an entry of `SIGNUP_ALLOWLIST` (`ana@example.com` or `*@example.com`). */
export function onAllowlist(config: ApprovalConfig, email: string): boolean {
  const address = email.trim().toLowerCase();
  const domain = address.slice(address.lastIndexOf('@') + 1);
  return config.SIGNUP_ALLOWLIST.split(',')
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
    .some((entry) =>
      entry.startsWith('*@') ? entry.slice(2) === domain : entry === address,
    );
}

/** The approval a new account starts with. */
export const initialApproval = (config: ApprovalConfig, email: string): Approval =>
  approvalRequired(config) && !onAllowlist(config, email) ? 'pending' : 'approved';

/** The user's approval as it applies now: `pending` counts as approved while approval is off. */
export function effectiveApproval(
  user: { approval: Approval },
  config: ApprovalConfig,
): Approval {
  if (user.approval === 'pending' && !approvalRequired(config)) return 'approved';
  return user.approval;
}

export const accountPending = () =>
  new AppError(
    403,
    'account_pending',
    'Your account is waiting for approval. We will email you once it is approved.',
  );
export const accountRejected = () =>
  new AppError(403, 'account_rejected', 'This account was not approved.');

/** The error a not-yet-approved (or rejected) user gets, or `null` when they are let in. */
export function approvalError(
  user: { approval: Approval },
  config: ApprovalConfig,
): AppError | null {
  switch (effectiveApproval(user, config)) {
    case 'pending':
      return accountPending();
    case 'rejected':
      return accountRejected();
    default:
      return null;
  }
}

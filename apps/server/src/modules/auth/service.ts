import type {
  ChangePasswordBody,
  LogInBody,
  ResendVerificationBody,
  ResetPasswordBody,
  ResetRequestBody,
  ResetRequestResponse,
  ResendVerificationResponse,
  SignUpBody,
  SignUpResponse,
  SignupReviewBody,
  SignupReviewResponse,
  VerifyEmailBody,
  VerifyEmailResponse,
} from '@graph-execution-cloud/contracts';
import { TERMS_VERSION } from '@graph-execution-cloud/contracts';
import { users, withTx, type Tx } from '@graph-execution-cloud/db';
import { and, eq, isNull } from 'drizzle-orm';
import type { Deps } from '../../deps.js';
import type { SendEmailPayload } from '../../emails/jobs.js';
import {
  approvalRequired,
  effectiveApproval,
  initialApproval,
} from '../../lib/approval.js';
import { accountSuspended, type UserRow } from '../../lib/auth.js';
import { sha256 } from '../../lib/crypto.js';
import { AppError } from '../../lib/errors.js';
import { disconnectAllApps } from '../connected-apps/service.js';
import {
  peekLinkToken,
  signLinkToken,
  verifyLinkToken,
} from '../../lib/link-tokens.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';

const VERIFY_TTL_SECONDS = 24 * 3600;
const REVIEW_TTL_SECONDS = 30 * 24 * 3600;

const emailTaken = () =>
  new AppError(
    409,
    'email_taken',
    'That email is already registered. Log in instead?',
  );
const verifyLinkInvalid = () =>
  new AppError(
    400,
    'link_invalid',
    'This verification link is no longer valid. Request a new one.',
  );

function validTimezone(tz: string | undefined): string | null {
  if (!tz) return null;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

export function isUniqueViolation(err: unknown): boolean {
  for (
    let e = err as { code?: string; cause?: unknown } | undefined;
    e;
    e = e.cause as typeof e
  ) {
    if (e.code === '23505') return true;
  }
  return false;
}

export async function queueVerifyEmail(
  deps: Deps,
  tx: Tx,
  user: { id: string; email: string },
  jobKey?: string,
): Promise<void> {
  const token = await signLinkToken(
    deps,
    { sub: user.id, purpose: 'verify', email: user.email },
    { expiresInSeconds: VERIFY_TTL_SECONDS },
  );
  const payload: SendEmailPayload = {
    to: user.email,
    template: 'verify_email',
    data: { link: `${deps.config.APP_URL}/verify?token=${token}` },
  };
  await deps.jobs.add(tx, 'send_email', payload, jobKey ? { jobKey } : {});
}

/**
 * Asks the owner (`SIGNUP_APPROVAL_EMAIL`) to approve a pending account, once its email is
 * verified. At most one email per account.
 */
export async function queueSignupReview(
  deps: Deps,
  tx: Tx,
  user: { id: string; email: string },
): Promise<void> {
  const to = deps.config.SIGNUP_APPROVAL_EMAIL;
  if (!to) return;
  const token = await signLinkToken(
    deps,
    { sub: user.id, purpose: 'review', email: user.email },
    { expiresInSeconds: REVIEW_TTL_SECONDS },
  );
  const payload: SendEmailPayload = {
    to,
    template: 'signup_review',
    data: {
      email: user.email,
      link: `${deps.config.APP_URL}/signup-review?token=${token}`,
    },
  };
  await deps.jobs.add(tx, 'send_email', payload, {
    jobKey: `signup_review:${user.id}`,
  });
}

/**
 * Marks the user's email verified. The first time, a pending account asks the owner for
 * approval.
 */
export async function markEmailVerified(
  deps: Deps,
  tx: Tx,
  userId: string,
  now: Date,
): Promise<void> {
  const [newly] = await tx
    .update(users)
    .set({ emailVerifiedAt: now })
    .where(and(eq(users.id, userId), isNull(users.emailVerifiedAt)))
    .returning({
      id: users.id,
      email: users.email,
      approval: users.approval,
    });
  if (newly?.approval === 'pending' && approvalRequired(deps.config))
    await queueSignupReview(deps, tx, newly);
}

export async function signUp(
  deps: Deps,
  body: SignUpBody,
): Promise<SignUpResponse> {
  const email = body.email.trim();
  const passwordHash = await hashPassword(body.password);
  const now = deps.clock.now();
  try {
    return await withTx(deps.db, async (tx) => {
      const [existing] = await tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.email, email))
        .limit(1);
      if (existing) throw emailTaken();
      const [user] = await tx
        .insert(users)
        .values({
          email,
          passwordHash,
          timezone: validTimezone(body.timezone),
          sessionsValidAfter: now,
          approval: initialApproval(deps.config, email),
          termsAcceptedAt: now,
          termsVersion: TERMS_VERSION,
        })
        .returning({ id: users.id, email: users.email });
      await queueVerifyEmail(deps, tx, user!);
      return { email: user!.email };
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw emailTaken();
    throw err;
  }
}

export async function resendVerification(
  deps: Deps,
  body: ResendVerificationBody,
): Promise<ResendVerificationResponse> {
  const email = body.email.trim();
  await withTx(deps.db, async (tx) => {
    const [user] = await tx
      .select({
        id: users.id,
        email: users.email,
        emailVerifiedAt: users.emailVerifiedAt,
      })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (!user || user.emailVerifiedAt) return;
    const minuteBucket = Math.floor(deps.clock.now().getTime() / 60_000);
    await queueVerifyEmail(
      deps,
      tx,
      user,
      `verify_email:${user.id}:${minuteBucket}`,
    );
  });
  return { ok: true };
}

export async function verifyEmail(
  deps: Deps,
  body: VerifyEmailBody,
): Promise<VerifyEmailResponse> {
  const claims = await verifyLinkToken(deps, body.token, 'verify');
  const [user] = await deps.db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(eq(users.id, claims.sub))
    .limit(1);
  if (
    !user ||
    !claims.email ||
    user.email.toLowerCase() !== claims.email.toLowerCase()
  )
    throw verifyLinkInvalid();
  const approval = await withTx(deps.db, async (tx) => {
    await markEmailVerified(deps, tx, user.id, deps.clock.now());
    const [row] = await tx
      .select({ approval: users.approval })
      .from(users)
      .where(eq(users.id, user.id));
    return row!.approval;
  });
  return {
    email: user.email,
    verified: true,
    approval: effectiveApproval({ approval }, deps.config),
  };
}

/* ---------------- Sign-up approval (SIGNUP_APPROVAL_EMAIL) ---------------- */

const reviewLinkInvalid = () =>
  new AppError(400, 'link_invalid', 'This review link is not valid.');

/**
 * The owner's "new sign-up" link: without `decision`, who asked and where the request stands;
 * with it, approves or rejects the account. Approving emails the user once. The owner can
 * change their mind while the link works. Throws `400 link_invalid` or `400 link_expired`.
 */
export async function reviewSignup(
  deps: Deps,
  body: SignupReviewBody,
): Promise<SignupReviewResponse> {
  const claims = await verifyLinkToken(deps, body.token, 'review');
  return withTx(deps.db, async (tx) => {
    const [user] = await tx
      .select({ id: users.id, email: users.email, approval: users.approval })
      .from(users)
      .where(eq(users.id, claims.sub))
      .for('update');
    if (
      !user ||
      !claims.email ||
      user.email.toLowerCase() !== claims.email.toLowerCase()
    )
      throw reviewLinkInvalid();
    if (!body.decision) return { email: user.email, approval: user.approval };

    const approval = body.decision === 'approve' ? 'approved' : 'rejected';
    if (approval !== user.approval) {
      await tx
        .update(users)
        .set({ approval, updatedAt: deps.clock.now() })
        .where(eq(users.id, user.id));
      if (approval === 'approved') {
        const payload: SendEmailPayload = {
          to: user.email,
          template: 'access_approved',
          data: { link: `${deps.config.APP_URL}/login` },
        };
        await deps.jobs.add(tx, 'send_email', payload, {
          jobKey: `access_approved:${user.id}`,
        });
      }
    }
    return { email: user.email, approval };
  });
}

const invalidCredentials = () =>
  new AppError(401, 'invalid_credentials', 'Email or password is wrong.');

/** Hashed once, lazily: checked against when the email is unknown, so timing doesn't reveal accounts. */
let dummyHash: Promise<string> | undefined;
const getDummyHash = () =>
  (dummyHash ??= hashPassword('gx-cloud-dummy-password-never-matches'));

/** Checks the email and password. Unverified users can log in (PRD 6.1). */
export async function logIn(deps: Deps, body: LogInBody): Promise<UserRow> {
  const email = body.email.trim();
  const [user] = await deps.db
    .select()
    .from(users)
    .where(eq(users.email, email))
    .limit(1);
  if (!user) {
    await verifyPassword(await getDummyHash(), body.password);
    throw invalidCredentials();
  }
  if (user.passwordHash === null) {
    await verifyPassword(await getDummyHash(), body.password);
    throw invalidCredentials();
  }
  if (!(await verifyPassword(user.passwordHash, body.password)))
    throw invalidCredentials();
  if (user.suspendedAt) throw accountSuspended();
  return user;
}

/** "Log out everywhere": every token issued before now stops working. */
export async function logOutEverywhere(
  deps: Deps,
  userId: string,
): Promise<void> {
  await withTx(deps.db, async (tx) => {
    await tx
      .update(users)
      .set({ sessionsValidAfter: deps.clock.now() })
      .where(eq(users.id, userId));
    // Connected apps too: their refresh tokens would otherwise mint new access tokens.
    await disconnectAllApps(tx, userId);
  });
}

/* ---------------- Password reset (PRD 7.1, data model §2) ---------------- */

const RESET_TTL_SECONDS = 3600;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const resetLinkInvalid = () =>
  new AppError(
    400,
    'reset_link_invalid',
    'This reset link expired or was already used. Request a new one.',
  );

/** The reset key depends on the current hash, so a link stops working once the password changes. */
const fingerprint = (passwordHash: string | null) =>
  sha256(passwordHash ?? '')
    .toString('hex')
    .slice(0, 32);

/** Always `{ ok: true }`: the answer doesn't reveal whether the account exists. */
export async function requestPasswordReset(
  deps: Deps,
  body: ResetRequestBody,
): Promise<ResetRequestResponse> {
  const email = body.email.trim();
  await withTx(deps.db, async (tx) => {
    const [user] = await tx
      .select({
        id: users.id,
        email: users.email,
        passwordHash: users.passwordHash,
        suspendedAt: users.suspendedAt,
      })
      .from(users)
      .where(eq(users.email, email))
      .limit(1);
    if (!user || user.suspendedAt) return;
    const token = await signLinkToken(
      deps,
      { sub: user.id, purpose: 'reset' },
      {
        expiresInSeconds: RESET_TTL_SECONDS,
        keySuffix: fingerprint(user.passwordHash),
      },
    );
    const payload: SendEmailPayload = {
      to: user.email,
      template: 'reset_password',
      data: { link: `${deps.config.APP_URL}/reset/new?token=${token}` },
    };
    const minuteBucket = Math.floor(deps.clock.now().getTime() / 60_000);
    await deps.jobs.add(tx, 'send_email', payload, {
      jobKey: `reset_password:${user.id}:${minuteBucket}`,
    });
  });
  return { ok: true };
}

/** Sets the new password, verifies the email and logs out every device. Throws `400 reset_link_invalid`. */
export async function resetPassword(
  deps: Deps,
  body: ResetPasswordBody,
): Promise<{ ok: true }> {
  const sub = peekLinkToken(body.token);
  if (!sub || !UUID_RE.test(sub)) throw resetLinkInvalid();
  const [user] = await deps.db
    .select({ id: users.id, passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, sub))
    .limit(1);
  if (!user) throw resetLinkInvalid();
  try {
    await verifyLinkToken(deps, body.token, 'reset', {
      keySuffix: fingerprint(user.passwordHash),
    });
  } catch (err) {
    if (err instanceof AppError) throw resetLinkInvalid();
    throw err;
  }
  // argon2 is slow: hash before taking the row lock.
  const passwordHash = await hashPassword(body.password);
  const now = deps.clock.now();
  await withTx(deps.db, async (tx) => {
    const [locked] = await tx
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, user.id))
      .for('update');
    // Another reset won the race: this token's key no longer matches.
    if (!locked || locked.passwordHash !== user.passwordHash)
      throw resetLinkInvalid();
    await tx
      .update(users)
      .set({ passwordHash, sessionsValidAfter: now, updatedAt: now })
      .where(eq(users.id, user.id));
    await markEmailVerified(deps, tx, user.id, now);
    await disconnectAllApps(tx, user.id);
  });
  return { ok: true };
}

/* ---------------- Change password (Settings) ---------------- */

const wrongCurrentPassword = () =>
  new AppError(400, 'wrong_password', "That isn't your current password.");

/**
 * Changes the password of a logged-in user after checking the current one.
 * It ends every session (the route then issues a fresh one for this browser)
 * but keeps connected apps and API keys, as GitHub does: unlike a reset, this
 * isn't account recovery. "Log out everywhere" disconnects the apps too.
 */
export async function changePassword(
  deps: Deps,
  userId: string,
  body: ChangePasswordBody,
): Promise<void> {
  const [user] = await deps.db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  if (!user) throw new AppError(401, 'unauthorized', 'Log in to continue.');
  if (user.passwordHash === null)
    throw new AppError(
      400,
      'no_password',
      "You don't have a password yet. Use Set a password.",
    );
  if (!(await verifyPassword(user.passwordHash, body.currentPassword)))
    throw wrongCurrentPassword();
  // argon2 is slow: hash before taking the row lock.
  const passwordHash = await hashPassword(body.newPassword);
  const now = deps.clock.now();
  await withTx(deps.db, async (tx) => {
    const [locked] = await tx
      .select({ passwordHash: users.passwordHash })
      .from(users)
      .where(eq(users.id, userId))
      .for('update');
    // The password changed since we checked it (another tab, or a reset).
    if (!locked || locked.passwordHash !== user.passwordHash)
      throw wrongCurrentPassword();
    await tx
      .update(users)
      .set({ passwordHash, sessionsValidAfter: now, updatedAt: now })
      .where(eq(users.id, userId));
  });
}

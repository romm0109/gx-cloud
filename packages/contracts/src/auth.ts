import { z } from 'zod';
import { gitHostName, gitHostText } from './git-host.js';

export const Email = z
  .string()
  .trim()
  .min(3)
  .max(254)
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/);
export type Email = z.infer<typeof Email>;

export const Password = z.string().min(12).max(256);
export type Password = z.infer<typeof Password>;

/** The version of the Terms of Service and Privacy Policy a sign-up accepts: their "last updated" date. */
export const TERMS_VERSION = '2026-12-09';

export const SignUpBody = z.object({
  email: Email,
  password: Password,
  timezone: z.string().max(64).optional(),
  /** The user ticked "I agree to the Terms of Service and Privacy Policy". */
  acceptedTerms: z.literal(true, {
    error:
      'Accept the Terms of Service and Privacy Policy to create an account.',
  }),
});
export type SignUpBody = z.infer<typeof SignUpBody>;

export const SignUpResponse = z.object({ email: z.string() });
export type SignUpResponse = z.infer<typeof SignUpResponse>;

export const ResendVerificationBody = z.object({ email: Email });
export type ResendVerificationBody = z.infer<typeof ResendVerificationBody>;

export const ResendVerificationResponse = z.object({ ok: z.literal(true) });
export type ResendVerificationResponse = z.infer<
  typeof ResendVerificationResponse
>;

export const VerifyEmailBody = z.object({ token: z.string().min(10) });
export type VerifyEmailBody = z.infer<typeof VerifyEmailBody>;

/**
 * Whether the owner let the account in. `pending` and `rejected` users can log in but see only
 * a waiting (or "not approved") screen; every other API call answers `403 account_pending`
 * or `403 account_rejected`.
 */
export const Approval = z.enum(['pending', 'approved', 'rejected']);
export type Approval = z.infer<typeof Approval>;

export const VerifyEmailResponse = z.object({
  email: z.string(),
  verified: z.literal(true),
  approval: Approval,
});
export type VerifyEmailResponse = z.infer<typeof VerifyEmailResponse>;

export const LogInBody = z.object({
  email: Email,
  password: z.string().min(1).max(256),
});
export type LogInBody = z.infer<typeof LogInBody>;

/** The logged-in user, as `GET /api/v1/me` returns it. `id` is the API id `usr_…`. */
export const Me = z.object({
  id: z.string(),
  email: z.string(),
  emailVerified: z.boolean(),
  approval: Approval,
  timezone: z.string().nullable(),
  createdAt: z.string(),
  /** False for an account that signed in with Google and hasn't set a password. */
  hasPassword: z.boolean(),
  google: z.object({ email: z.string() }).nullable(),
});
export type Me = z.infer<typeof Me>;

/** `POST /api/v1/auth/signup-review`: the owner opens the link from the "new sign-up" email. */
export const SignupReviewBody = z.object({
  token: z.string().min(10),
  /** Omitted: only read who asked and where the request stands. */
  decision: z.enum(['approve', 'reject']).optional(),
});
export type SignupReviewBody = z.infer<typeof SignupReviewBody>;

export const SignupReviewResponse = z.object({
  email: z.string(),
  approval: Approval,
});
export type SignupReviewResponse = z.infer<typeof SignupReviewResponse>;

export const ResetRequestBody = z.object({ email: Email });
export type ResetRequestBody = z.infer<typeof ResetRequestBody>;

export const ResetRequestResponse = z.object({ ok: z.literal(true) });
export type ResetRequestResponse = z.infer<typeof ResetRequestResponse>;

export const ResetPasswordBody = z.object({
  token: z.string().min(10),
  password: Password,
});
export type ResetPasswordBody = z.infer<typeof ResetPasswordBody>;

/** `POST /api/v1/auth/change-password`: from Settings, while logged in. */
export const ChangePasswordBody = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: Password,
});
export type ChangePasswordBody = z.infer<typeof ChangePasswordBody>;

/** `DELETE /api/v1/account`: the user types their account email to confirm. */
export const DeleteAccountBody = z.object({
  confirmEmail: z.string().max(254),
});
export type DeleteAccountBody = z.infer<typeof DeleteAccountBody>;

/** `GET /api/v1/account/summary`: what deleting the account removes, for its confirmation. */
export const AccountSummary = z.object({
  /** Every run of the account, ended ones included. */
  runCount: z.number().int(),
  /** Runs still working (opening their PRs included): deleting the account cancels them. */
  liveRunCount: z.number().int(),
});
export type AccountSummary = z.infer<typeof AccountSummary>;

export const AuthIntent = z.enum(['login', 'signup', 'link']);
export type AuthIntent = z.infer<typeof AuthIntent>;

export const AuthProvider = z.enum(['google', 'github']);
export type AuthProvider = z.infer<typeof AuthProvider>;

export const AuthMethods = z.object({
  google: z.boolean(),
  github: z.literal(true),
  /** Where the repos are, and what "Continue with …" signs in to. Its accounts use the `github` fields. */
  gitHost: z
    .object({ kind: z.enum(['github', 'gitlab']), url: z.string() })
    .default({ kind: 'github', url: 'https://github.com' }),
  /** The one model every Claude run uses, when the server has its own (`AI_MODEL`). */
  ownModel: z.string().nullable().default(null),
});
export type AuthMethods = z.infer<typeof AuthMethods>;

export const SignUpEmailBody = z.object({ email: Email });
export type SignUpEmailBody = z.infer<typeof SignUpEmailBody>;

export const AuthErrorCode = z.enum([
  'cancelled',
  'provider_unavailable',
  'expired',
  'logged_out',
  'rate_limited',
  'suspended',
  'google_linked_elsewhere',
  'google_already_linked',
  'google_email_conflict',
  'github_email_conflict',
]);
export type AuthErrorCode = z.infer<typeof AuthErrorCode>;

/** Texts for `?auth_error=`; `{provider}` becomes Google or GitHub. */
export const AUTH_ERROR_MESSAGES: Record<AuthErrorCode, string> = {
  cancelled: '{provider} sign-in was cancelled.',
  provider_unavailable:
    "{provider} didn't respond. Try again or use your email.",
  expired: 'That sign-in took too long. Try again.',
  logged_out: 'Your session ended. Log in to continue.',
  // Both start routes count 15 minutes.
  rate_limited: 'Too many attempts. Try again in 15 minutes.',
  suspended: 'This account is suspended.',
  google_linked_elsewhere:
    'That Google account is already linked to another gx account.',
  google_already_linked:
    'Your gx account already has another Google account linked. Unlink it first, then link this one.',
  google_email_conflict:
    'Your gx account is linked to a different Google account. Log in with that one or with your password.',
  github_email_conflict:
    'Your gx account is connected to a different GitHub account. Log in with that one or with your password.',
};

/** The message for an `auth_error` code, or null when the code is unknown. */
export function authErrorMessage(
  code: string,
  provider: 'google' | 'github',
): string | null {
  if (!Object.hasOwn(AUTH_ERROR_MESSAGES, code)) return null;
  return gitHostText(AUTH_ERROR_MESSAGES[code as AuthErrorCode]).replaceAll(
    '{provider}',
    provider === 'google' ? 'Google' : gitHostName(),
  );
}

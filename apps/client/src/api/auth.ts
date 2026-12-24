import type {
  AuthMethods,
  ChangePasswordBody,
  LogInBody,
  Me,
  ResendVerificationBody,
  ResendVerificationResponse,
  ResetPasswordBody,
  ResetRequestBody,
  ResetRequestResponse,
  SignUpBody,
  SignUpEmailBody,
  SignUpResponse,
  SignupReviewBody,
  SignupReviewResponse,
  VerifyEmailBody,
  VerifyEmailResponse,
} from '@graph-execution-cloud/contracts';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { apiFetch, apiUrl, type ApiError } from './client';

function browserTimezone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

export function useSignUp() {
  return useMutation<SignUpResponse, ApiError, Omit<SignUpBody, 'timezone'>>({
    mutationFn: (b) =>
      apiFetch<SignUpResponse>('/api/v1/auth/signup', {
        method: 'POST',
        json: { ...b, timezone: browserTimezone() } satisfies SignUpBody,
      }),
  });
}

export function useResendVerification() {
  return useMutation<
    ResendVerificationResponse,
    ApiError,
    ResendVerificationBody
  >({
    mutationFn: (b) =>
      apiFetch<ResendVerificationResponse>('/api/v1/auth/resend-verification', {
        method: 'POST',
        json: b,
      }),
  });
}

export function useVerifyEmail() {
  return useMutation<VerifyEmailResponse, ApiError, VerifyEmailBody>({
    mutationFn: (b) =>
      apiFetch<VerifyEmailResponse>('/api/v1/auth/verify-email', {
        method: 'POST',
        json: b,
      }),
  });
}

export const ME_KEY = ['me'] as const;

/** The logged-in user. Errors with `ApiError` 401 when there's no session. */
export function useMe() {
  return useQuery<Me, ApiError>({
    queryKey: ME_KEY,
    queryFn: () => apiFetch<Me>('/api/v1/me'),
    staleTime: 60_000,
    // The link in the email opens another tab: coming back must show the email as verified.
    refetchOnWindowFocus: (q) =>
      q.state.data?.emailVerified === false ? 'always' : false,
    retry: false,
  });
}

export function useLogIn() {
  const qc = useQueryClient();
  return useMutation<Me, ApiError, LogInBody>({
    mutationFn: (b) =>
      apiFetch<Me>('/api/v1/auth/login', { method: 'POST', json: b }),
    onSuccess: (me) => qc.setQueryData(ME_KEY, me),
  });
}

export function useLogOut() {
  const qc = useQueryClient();
  return useMutation<void, ApiError, void>({
    mutationFn: () => apiFetch<void>('/api/v1/auth/logout', { method: 'POST' }),
    onSettled: () => qc.clear(),
  });
}

export function useRequestPasswordReset() {
  return useMutation<ResetRequestResponse, ApiError, ResetRequestBody>({
    mutationFn: (b) =>
      apiFetch<ResetRequestResponse>('/api/v1/auth/reset-request', {
        method: 'POST',
        json: b,
      }),
  });
}

/** Sets a new password from the email link. The server ends every session, this browser's too. */
export function useResetPassword() {
  const qc = useQueryClient();
  return useMutation<void, ApiError, ResetPasswordBody>({
    mutationFn: (b) =>
      apiFetch<void>('/api/v1/auth/reset', { method: 'POST', json: b }),
    onSuccess: () => qc.removeQueries({ queryKey: ME_KEY }),
  });
}

/** Changes the password from Settings. The server ends every other session and keeps this one. */
export function useChangePassword() {
  return useMutation<void, ApiError, ChangePasswordBody>({
    mutationFn: (b) =>
      apiFetch<void>('/api/v1/auth/change-password', {
        method: 'POST',
        json: b,
      }),
  });
}

/** The owner's "new sign-up" link: reads the request, or approves or rejects it with `decision`. */
export function useSignupReview() {
  return useMutation<SignupReviewResponse, ApiError, SignupReviewBody>({
    mutationFn: (b) =>
      apiFetch<SignupReviewResponse>('/api/v1/auth/signup-review', {
        method: 'POST',
        json: b,
      }),
  });
}

/**
 * Which sign-in methods the server offers. While it loads (or if it fails) `data` is undefined
 * and the UI assumes Google is available, so the buttons don't jump when the answer arrives.
 */
export function useAuthMethods() {
  return useQuery<AuthMethods, ApiError>({
    queryKey: ['auth-methods'],
    queryFn: () => apiFetch<AuthMethods>('/api/v1/auth/methods'),
    staleTime: 5 * 60_000,
    retry: false,
  });
}

/** Finishes a GitHub sign-up that came without a verified email. */
export function useSignUpEmail() {
  return useMutation<SignUpResponse, ApiError, SignUpEmailBody>({
    mutationFn: (b) =>
      apiFetch<SignUpResponse>('/api/v1/auth/signup/email', {
        method: 'POST',
        json: b,
      }),
  });
}

/** The link that starts a provider sign-in; `next` is omitted when it is `/home`. */
export function providerStartUrl(
  provider: 'google' | 'github',
  intent: 'login' | 'signup',
  next?: string,
): string {
  let q = `intent=${intent}`;
  if (next && next !== '/home') q += `&next=${encodeURIComponent(next)}`;
  return apiUrl(`/api/v1/auth/${provider}/start?${q}`);
}

/** Unlinks the Google identity; the server answers 409 when it is the last way to log in. */
export function useUnlinkGoogle() {
  const qc = useQueryClient();
  return useMutation<void, ApiError, void>({
    mutationFn: () =>
      apiFetch<void>('/api/v1/auth/identities/google', { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ME_KEY }),
  });
}

/** Emails the user a link to set a password (the reset-request call). */
export const useSetPasswordEmail = useRequestPasswordReset;

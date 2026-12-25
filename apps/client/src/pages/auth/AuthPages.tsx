// §6.1 Sign up, log in, verify email, password reset. Design: docs/design/dashboard/screens/Auth.dc.html
import {
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';
import {
  gitHostName,
  authErrorMessage,
} from '@graph-execution-cloud/contracts';
import {
  providerStartUrl,
  useAuthMethods,
  useLogIn,
  useRequestPasswordReset,
  useResendVerification,
  useResetPassword,
  useSignUp,
  useSignUpEmail,
  useVerifyEmail,
} from '../../api/auth';
import { ApiError } from '../../api/client';
import { BrandLink } from '../../components/BrandLink';
import { Icon } from '../../components/Icon';
import { mmss, useCooldown } from '../../lib/cooldown';
import { useForcedDark } from '../../theme';
import { AuthScene } from './AuthScene';
import './AuthPages.css';

const MIN_PASSWORD = 12;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function emailError(v: string): string | null {
  if (!v.trim()) return 'Enter your email.';
  if (!EMAIL_RE.test(v.trim()))
    return 'Enter a valid email, like you@company.com.';
  return null;
}

/** Email passed between screens through router state. */
function useStateEmail(fallback = 'you@company.com') {
  const loc = useLocation();
  const s = loc.state as { email?: string } | null;
  return s?.email || fallback;
}

/** The entrance plays on the first of these pages only, not again between log in and sign up. */
let shown = false;

export function AuthLayout({ children }: { children: ReactNode }) {
  useForcedDark();
  const [still] = useState(shown);
  useEffect(() => {
    shown = true;
  }, []);
  return (
    <main className="auth-wrap" data-still={still ? '' : undefined}>
      <div className="auth-pane">
        <BrandLink className="auth-brand" />
        {children}
      </div>
      <AuthScene />
    </main>
  );
}

function Field({
  id,
  label,
  error,
  hint,
  labelAside,
  ...input
}: {
  id: string;
  label: string;
  error?: string | null;
  hint?: ReactNode;
  labelAside?: ReactNode;
} & React.InputHTMLAttributes<HTMLInputElement>) {
  const errId = `${id}-err`;
  const hintId = `${id}-hint`;
  const describedBy =
    [error ? errId : null, hint ? hintId : null].filter(Boolean).join(' ') ||
    undefined;
  return (
    <div className="auth-field">
      {labelAside ? (
        <div className="auth-label-row">
          <label htmlFor={id}>{label}</label>
          {labelAside}
        </div>
      ) : (
        <label htmlFor={id}>{label}</label>
      )}
      <input
        id={id}
        className="auth-input"
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        {...input}
      />
      {error && (
        <p id={errId} role="alert" className="auth-error">
          <Icon
            name="alert"
            size={15}
            strokeWidth={2.2}
            style={{ marginTop: 2 }}
          />
          <span>{error}</span>
        </p>
      )}
      {hint && (
        <p id={hintId} className="hint">
          {hint}
        </p>
      )}
    </div>
  );
}

function IconTile({
  tone,
  children,
}: {
  tone: 'accent' | 'ok';
  children: ReactNode;
}) {
  return (
    <span aria-hidden="true" className={`auth-tile auth-tile-${tone}`}>
      {children}
    </span>
  );
}

/**
 * A same-site path (`/x`), or null. Never `//host`, nor what browsers read as that: `/\host`, or
 * with a tab or line break after the first slash.
 */
function safePath(v: unknown): string | null {
  return typeof v === 'string' && /^\/(?![/\\\s])/.test(v) ? v : null;
}

/**
 * The `?auth_error` message in `params`, or null. Unknown codes are ignored.
 * An unknown or missing `provider` counts as GitHub.
 */
function providerErrorMessage(params: URLSearchParams): string | null {
  const code = params.get('auth_error');
  if (!code) return null;
  const provider = params.get('provider') === 'google' ? 'google' : 'github';
  return authErrorMessage(code, provider);
}

/** "Continue with Google / GitHub", the Terms line and an "or" divider. */
/** Google's "G", in its own colours as its brand rules ask. */
function GoogleMark() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48" aria-hidden="true">
      <path
        fill="#EA4335"
        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
      />
      <path
        fill="#4285F4"
        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
      />
      <path
        fill="#FBBC05"
        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
      />
      <path
        fill="#34A853"
        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
      />
    </svg>
  );
}

export function ProviderButtons({
  intent,
  next,
}: {
  intent: 'login' | 'signup';
  next?: string;
}) {
  const methods = useAuthMethods();
  // Until the server answers we assume Google is on, so the buttons don't shift.
  const showGoogle = methods.data?.google ?? true;
  return (
    <div className="auth-providers">
      {showGoogle && (
        <a
          className="btn auth-provider"
          href={providerStartUrl('google', intent, next)}
        >
          <GoogleMark />
          Continue with Google
        </a>
      )}
      <a
        className="btn auth-provider"
        href={providerStartUrl('github', intent, next)}
      >
        <Icon name="github" size={17} />
        Continue with {gitHostName()}
      </a>
      <p className="auth-provider-terms">
        By continuing you accept the <Link to="/terms">Terms of Service</Link>{' '}
        and <Link to="/privacy">Privacy Policy</Link>.
      </p>
      <div className="auth-divider" role="separator">
        <span>or</span>
      </div>
    </div>
  );
}

/* ---------------- Sign up ---------------- */

export function SignUpPage() {
  const nav = useNavigate();
  const ids = useId();
  const loc = useLocation();
  const notice =
    typeof (loc.state as { notice?: unknown } | null)?.notice === 'string'
      ? (loc.state as { notice: string }).notice
      : null;
  const [params] = useSearchParams();
  const authError = providerErrorMessage(params);
  const next = safePath(params.get('next')) ?? undefined;
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [agreed, setAgreed] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [taken, setTaken] = useState(false);
  const signUp = useSignUp();
  const otherError =
    signUp.error &&
    !(signUp.error instanceof ApiError && signUp.error.code === 'email_taken')
      ? signUp.error.message
      : null;

  const eErr = submitted ? emailError(email) : null;
  const pErr =
    submitted && password.length < MIN_PASSWORD
      ? `Use at least ${MIN_PASSWORD} characters.`
      : null;
  const tErr =
    submitted && !agreed
      ? 'Accept the Terms of Service and Privacy Policy to continue.'
      : null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setTaken(false);
    if (emailError(email) || password.length < MIN_PASSWORD || !agreed) return;
    signUp.mutate(
      { email: email.trim(), password, acceptedTerms: true },
      {
        onSuccess: (res) =>
          nav('/check-email', { state: { email: res.email } }),
        onError: (err) => {
          if (err instanceof ApiError && err.code === 'email_taken')
            setTaken(true);
        },
      },
    );
  };

  const takenMsg = taken && !eErr && (
    <>
      That email is already registered.{' '}
      <Link
        to="/login"
        state={{ email }}
        style={{ color: 'var(--err)', fontWeight: 600 }}
      >
        Log in instead?
      </Link>
    </>
  );

  return (
    <AuthLayout>
      <form
        className="auth-card"
        aria-labelledby={`${ids}-h`}
        onSubmit={onSubmit}
        noValidate
      >
        <h1 id={`${ids}-h`}>Create your account</h1>
        {authError && (
          <p role="alert" className="auth-banner-err">
            {authError}
          </p>
        )}
        <ProviderButtons intent="signup" next={next} />
        {notice && (
          <p
            role="status"
            aria-live="polite"
            style={{ fontSize: 14, color: 'var(--ok)' }}
          >
            {notice}
          </p>
        )}
        <Field
          id={`${ids}-e`}
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="you@company.com"
          value={email}
          onChange={(e) => {
            setEmail(e.target.value);
            setTaken(false);
          }}
          error={eErr}
        />
        {takenMsg && (
          <p role="alert" className="auth-error" style={{ marginTop: -8 }}>
            <Icon
              name="alert"
              size={15}
              strokeWidth={2.2}
              style={{ marginTop: 2 }}
            />
            <span>{takenMsg}</span>
          </p>
        )}
        <Field
          id={`${ids}-p`}
          label="Password"
          type="password"
          autoComplete="new-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={pErr}
          hint={pErr ? undefined : `At least ${MIN_PASSWORD} characters.`}
        />
        <div className="auth-field">
          <label htmlFor={`${ids}-t`} className="auth-check">
            <input
              id={`${ids}-t`}
              type="checkbox"
              checked={agreed}
              onChange={(e) => setAgreed(e.target.checked)}
              aria-invalid={tErr ? true : undefined}
              aria-describedby={tErr ? `${ids}-t-err` : undefined}
            />
            <span>
              I agree to the{' '}
              <Link to="/terms" target="_blank" rel="noopener">
                Terms of Service
              </Link>{' '}
              and{' '}
              <Link to="/privacy" target="_blank" rel="noopener">
                Privacy Policy
              </Link>
              .
            </span>
          </label>
          {tErr && (
            <p id={`${ids}-t-err`} role="alert" className="auth-error">
              <Icon
                name="alert"
                size={15}
                strokeWidth={2.2}
                style={{ marginTop: 2 }}
              />
              <span>{tErr}</span>
            </p>
          )}
        </div>
        {otherError && (
          <p role="alert" className="auth-banner-err">
            {otherError}
          </p>
        )}
        <button
          type="submit"
          className="btn btn-primary auth-submit"
          disabled={signUp.isPending}
        >
          {signUp.isPending ? 'Creating account…' : 'Create account'}
        </button>
        <p className="auth-foot">
          Have an account? <Link to="/login">Log in</Link>
        </p>
      </form>
    </AuthLayout>
  );
}

/* ---------------- Log in ---------------- */

export function LogInPage() {
  const nav = useNavigate();
  const ids = useId();
  const loc = useLocation();
  const state = loc.state as {
    email?: string;
    from?: unknown;
    notice?: unknown;
  } | null;
  const initial = state?.email ?? '';
  const notice = typeof state?.notice === 'string' ? state.notice : null;
  const [params] = useSearchParams();
  // RequireAuth puts the page it came from, query included, in `from`. When the server sent a
  // failed provider sign-in to `/connect/<uid>?auth_error=…`, the error rides along in there.
  const fromState = safePath(state?.from);
  const fromQuery = new URLSearchParams(fromState?.split('?')[1] ?? '');
  const authError =
    providerErrorMessage(params) ?? providerErrorMessage(fromQuery);
  let fromClean = fromState;
  if (fromState?.includes('?')) {
    fromQuery.delete('auth_error');
    fromQuery.delete('provider');
    const rest = fromQuery.toString();
    fromClean = fromState.split('?')[0]! + (rest ? `?${rest}` : '');
  }
  // Back to the page RequireAuth sent us from, else a valid `?next=`; only same-site paths.
  // Home sends a user who hasn't finished onboarding there, everyone else to the runs.
  const from = fromClean ?? safePath(params.get('next')) ?? '/home';
  const [email, setEmail] = useState(initial);
  const [password, setPassword] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [wrong, setWrong] = useState(false);
  const logIn = useLogIn();
  const otherError =
    logIn.error &&
    !(
      logIn.error instanceof ApiError &&
      logIn.error.code === 'invalid_credentials'
    )
      ? logIn.error.message
      : null;

  const eErr = submitted ? emailError(email) : null;
  const pErr = submitted && !password ? 'Enter your password.' : null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    setWrong(false);
    if (emailError(email) || !password) return;
    logIn.mutate(
      { email: email.trim(), password },
      {
        onSuccess: () => nav(from, { replace: true }),
        onError: (err) => {
          if (err instanceof ApiError && err.code === 'invalid_credentials')
            setWrong(true);
        },
      },
    );
  };

  return (
    <AuthLayout>
      <form
        className="auth-card"
        aria-labelledby={`${ids}-h`}
        onSubmit={onSubmit}
        noValidate
      >
        <h1 id={`${ids}-h`}>Log in</h1>
        {authError && (
          <p role="alert" className="auth-banner-err">
            {authError}
          </p>
        )}
        <ProviderButtons intent="login" next={from} />
        {notice && (
          <p
            role="status"
            aria-live="polite"
            style={{ fontSize: 14, color: 'var(--ok)' }}
          >
            {notice}
          </p>
        )}
        <Field
          id={`${ids}-e`}
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="you@company.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={eErr}
        />
        <Field
          id={`${ids}-p`}
          label="Password"
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          error={pErr}
          labelAside={
            <Link to="/reset" state={{ email }} style={{ fontSize: 13 }}>
              Forgot password?
            </Link>
          }
        />
        {wrong && (
          <p role="alert" className="auth-banner-err">
            Email or password is wrong. Try again or{' '}
            <Link to="/reset" state={{ email }}>
              reset your password
            </Link>
            .
          </p>
        )}
        {!wrong && otherError && (
          <p role="alert" className="auth-banner-err">
            {otherError}
          </p>
        )}
        <button
          type="submit"
          className="btn btn-primary auth-submit"
          disabled={logIn.isPending}
        >
          Log in
        </button>
        <p className="auth-foot">
          New here? <Link to="/signup">Create an account</Link>
        </p>
      </form>
    </AuthLayout>
  );
}

/* ---------------- Sign up: email for a GitHub account ---------------- */

export function SignUpEmailPage() {
  const nav = useNavigate();
  const ids = useId();
  const [email, setEmail] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const signUpEmail = useSignUpEmail();
  const eErr = submitted ? emailError(email) : null;
  const err = signUpEmail.error;
  const expired = err instanceof ApiError && err.code === 'link_invalid';

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (emailError(email)) return;
    signUpEmail.mutate(
      { email: email.trim() },
      {
        onSuccess: (res) =>
          nav('/check-email', { state: { email: res.email } }),
      },
    );
  };

  return (
    <AuthLayout>
      <form
        className="auth-card"
        aria-labelledby={`${ids}-h`}
        onSubmit={onSubmit}
        noValidate
      >
        <h1 id={`${ids}-h`}>One more step</h1>
        <p>
          {gitHostName()} didn&apos;t share a verified email. Which email should
          gx use?
        </p>
        <Field
          id={`${ids}-e`}
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="you@company.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={eErr}
        />
        {err && (
          <p role="alert" className="auth-banner-err">
            {err.message}
          </p>
        )}
        {expired && (
          <a
            className="btn auth-provider"
            href={providerStartUrl('github', 'signup')}
          >
            Continue with {gitHostName()}
          </a>
        )}
        <button
          type="submit"
          className="btn btn-primary auth-submit"
          disabled={signUpEmail.isPending}
        >
          Continue
        </button>
      </form>
    </AuthLayout>
  );
}

/* ---------------- Check your email ---------------- */

export function CheckEmailPage() {
  const ids = useId();
  const email = useStateEmail();
  const hasEmail = Boolean(
    (useLocation().state as { email?: string } | null)?.email,
  );
  const [left, start] = useCooldown();
  const [sent, setSent] = useState(false);
  const resend = useResendVerification();

  return (
    <AuthLayout>
      <section className="auth-card" aria-labelledby={`${ids}-h`}>
        <IconTile tone="accent">
          <Icon name="mail" size={24} />
        </IconTile>
        <h1 id={`${ids}-h`}>Check your email</h1>
        <p className="fg2">
          We sent a link to{' '}
          <strong style={{ color: 'var(--fg)' }}>{email}</strong>. Open it to
          verify your account. It expires in 24 hours.
        </p>
        <button
          type="button"
          className="btn auth-submit"
          disabled={left > 0 || resend.isPending || !hasEmail}
          onClick={() => {
            resend.mutate(
              { email },
              {
                onSuccess: () => {
                  setSent(true);
                  start();
                },
              },
            );
          }}
        >
          Resend email
        </button>
        {resend.error && (
          <p role="alert" className="auth-banner-err">
            {resend.error.message}
          </p>
        )}
        <p aria-live="polite" style={{ fontSize: 13, color: 'var(--ok)' }}>
          {sent &&
            (left > 0
              ? `Sent again. You can resend in ${mmss(left)}.`
              : 'Sent again.')}
        </p>
        <p className="auth-foot">
          Wrong address? <Link to="/signup">Start over</Link>
        </p>
      </section>
    </AuthLayout>
  );
}

/* ---------------- Verify email (from the email link) ---------------- */

const MISSING_TOKEN_MESSAGE =
  'This verification link is incomplete. Request a new one.';

/** Mail clients sometimes keep the full stop that follows the link in the email text. */
function cleanToken(raw: string | null): string {
  return (raw ?? '').trim().replace(/[.,;:!?)\]]+$/, '');
}

export function VerifyEmailPage() {
  const ids = useId();
  const nav = useNavigate();
  const [params] = useSearchParams();
  const token = cleanToken(params.get('token'));
  const { mutateAsync: verify } = useVerifyEmail();
  const resend = useResendVerification();
  const started = useRef(false);
  // Kept in local state, not read from the mutation: StrictMode's remount detaches the mutation's observer.
  const [result, setResult] = useState<
    | { state: 'pending' }
    | { state: 'ok'; email: string; waiting: boolean }
    | { state: 'error'; message: string }
  >({ state: 'pending' });
  const [email, setEmail] = useState('');
  const [submitted, setSubmitted] = useState(false);

  useEffect(() => {
    // StrictMode runs effects twice in dev: send the request once.
    if (started.current || !token) return;
    started.current = true;
    verify({ token }).then(
      (res) =>
        setResult({
          state: 'ok',
          email: res.email,
          waiting: res.approval === 'pending',
        }),
      (err: unknown) =>
        setResult({
          state: 'error',
          message: err instanceof Error ? err.message : MISSING_TOKEN_MESSAGE,
        }),
    );
  }, [token, verify]);

  if (token && result.state === 'pending') {
    return (
      <AuthLayout>
        <section
          className="auth-card"
          aria-labelledby={`${ids}-h`}
          aria-busy="true"
        >
          <IconTile tone="accent">
            <Icon name="mail" size={24} />
          </IconTile>
          <h1 id={`${ids}-h`}>Verifying your email…</h1>
        </section>
      </AuthLayout>
    );
  }

  if (result.state === 'ok') {
    const verified = result.email;
    return (
      <AuthLayout>
        <section className="auth-card" aria-labelledby={`${ids}-h`}>
          <IconTile tone="ok">
            <Icon name="check" size={24} strokeWidth={2.4} />
          </IconTile>
          <h1 id={`${ids}-h`}>Email verified</h1>
          {result.waiting ? (
            <p className="fg2">
              <strong style={{ color: 'var(--fg)' }}>{verified}</strong> is
              verified. gx Cloud is invite-only for now: your account is waiting
              for approval, and we'll email you as soon as it's ready.
            </p>
          ) : (
            <p className="fg2">
              <strong style={{ color: 'var(--fg)' }}>{verified}</strong> is
              verified. Log in to set up gx Cloud.
            </p>
          )}
          <Link
            to="/login"
            state={{ email: verified }}
            className="btn btn-primary auth-submit"
          >
            Log in
          </Link>
        </section>
      </AuthLayout>
    );
  }

  const message =
    result.state === 'error' ? result.message : MISSING_TOKEN_MESSAGE;
  const eErr = submitted ? emailError(email) : null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (emailError(email)) return;
    const to = email.trim();
    resend.mutate(
      { email: to },
      { onSuccess: () => nav('/check-email', { state: { email: to } }) },
    );
  };

  return (
    <AuthLayout>
      <form
        className="auth-card"
        aria-labelledby={`${ids}-h`}
        onSubmit={onSubmit}
        noValidate
      >
        <h1 id={`${ids}-h`}>This link doesn't work</h1>
        <p role="alert" className="auth-banner-err">
          {message}
        </p>
        <Field
          id={`${ids}-e`}
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="you@company.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={eErr}
        />
        {resend.error && (
          <p role="alert" className="auth-banner-err">
            {resend.error.message}
          </p>
        )}
        <button
          type="submit"
          className="btn btn-primary auth-submit"
          disabled={resend.isPending}
        >
          Send a new link
        </button>
        <p className="auth-foot">
          Already verified? <Link to="/login">Log in</Link>
        </p>
      </form>
    </AuthLayout>
  );
}

/* ---------------- Reset request ---------------- */

export function ResetRequestPage() {
  const nav = useNavigate();
  const ids = useId();
  const loc = useLocation();
  const [email, setEmail] = useState(
    (loc.state as { email?: string } | null)?.email ?? '',
  );
  const [submitted, setSubmitted] = useState(false);
  const request = useRequestPasswordReset();
  const eErr = submitted ? emailError(email) : null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (emailError(email)) return;
    const to = email.trim();
    request.mutate(
      { email: to },
      { onSuccess: () => nav('/reset/sent', { state: { email: to } }) },
    );
  };

  return (
    <AuthLayout>
      <form
        className="auth-card"
        aria-labelledby={`${ids}-h`}
        onSubmit={onSubmit}
        noValidate
      >
        <h1 id={`${ids}-h`}>Reset your password</h1>
        <p className="fg2">Enter your email and we'll send a reset link.</p>
        <Field
          id={`${ids}-e`}
          label="Email"
          type="email"
          autoComplete="email"
          placeholder="you@company.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          error={eErr}
        />
        {request.error && (
          <p role="alert" className="auth-banner-err">
            {request.error.message}
          </p>
        )}
        <button
          type="submit"
          className="btn btn-primary auth-submit"
          disabled={request.isPending}
        >
          Send reset link
        </button>
        <p className="auth-foot">
          <Link to="/login">Back to log in</Link>
        </p>
      </form>
    </AuthLayout>
  );
}

/* ---------------- Reset sent ---------------- */

export function ResetSentPage() {
  const ids = useId();
  const email = useStateEmail();
  const hasEmail = Boolean(
    (useLocation().state as { email?: string } | null)?.email,
  );
  const [left, start] = useCooldown();
  const [again, setAgain] = useState(false);
  const request = useRequestPasswordReset();

  return (
    <AuthLayout>
      <section className="auth-card" aria-labelledby={`${ids}-h`}>
        <IconTile tone="ok">
          <Icon name="check" size={24} strokeWidth={2.4} />
        </IconTile>
        <h1 id={`${ids}-h`}>Reset link sent</h1>
        <p className="fg2">
          If <strong style={{ color: 'var(--fg)' }}>{email}</strong> has an
          account, a link is on its way. It works once and expires in 1 hour.
        </p>
        {request.error && (
          <p role="alert" className="auth-banner-err">
            {request.error.message}
          </p>
        )}
        <p aria-live="polite" style={{ fontSize: 13, color: 'var(--ok)' }}>
          {again &&
            (left > 0
              ? `Sent again. You can resend in ${mmss(left)}.`
              : 'Sent again.')}
        </p>
        <p className="auth-foot">
          Nothing arrived?{' '}
          <button
            type="button"
            className="auth-linkbtn"
            disabled={left > 0 || request.isPending || !hasEmail}
            onClick={() => {
              request.mutate(
                { email },
                {
                  onSuccess: () => {
                    setAgain(true);
                    start();
                  },
                },
              );
            }}
          >
            Send again
          </button>
        </p>
      </section>
    </AuthLayout>
  );
}

/* ---------------- Set new password ---------------- */

export function ResetNewPage() {
  const nav = useNavigate();
  const ids = useId();
  const [params] = useSearchParams();
  const token = cleanToken(params.get('token'));
  const [p1, setP1] = useState('');
  const [p2, setP2] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const resetPassword = useResetPassword();
  const linkInvalid =
    resetPassword.error instanceof ApiError &&
    resetPassword.error.code === 'reset_link_invalid';

  const e1 =
    submitted && p1.length < MIN_PASSWORD
      ? `Use at least ${MIN_PASSWORD} characters.`
      : null;
  const e2 =
    submitted && !e1 && p1 !== p2 ? "The passwords don't match." : null;

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    setSubmitted(true);
    if (p1.length < MIN_PASSWORD || p1 !== p2) return;
    resetPassword.mutate(
      { token, password: p1 },
      {
        onSuccess: () =>
          nav('/login', {
            replace: true,
            state: { notice: 'Password saved. Log in with your new password.' },
          }),
      },
    );
  };

  if (!token) {
    return (
      <AuthLayout>
        <section className="auth-card" aria-labelledby={`${ids}-h`}>
          <h1 id={`${ids}-h`}>This link doesn't work</h1>
          <p className="fg2">
            Open the reset link from your email, or request a new one.
          </p>
          <Link to="/reset" className="btn btn-primary auth-submit">
            Request a new link
          </Link>
        </section>
      </AuthLayout>
    );
  }

  return (
    <AuthLayout>
      <form
        className="auth-card"
        aria-labelledby={`${ids}-h`}
        onSubmit={onSubmit}
        noValidate
      >
        <h1 id={`${ids}-h`}>Set a new password</h1>
        <Field
          id={`${ids}-1`}
          label="New password"
          type="password"
          autoComplete="new-password"
          value={p1}
          onChange={(e) => setP1(e.target.value)}
          error={e1}
          hint={e1 ? undefined : `At least ${MIN_PASSWORD} characters.`}
        />
        <Field
          id={`${ids}-2`}
          label="Confirm password"
          type="password"
          autoComplete="new-password"
          value={p2}
          onChange={(e) => setP2(e.target.value)}
          error={e2}
        />
        {resetPassword.error && (
          <p role="alert" className="auth-banner-err">
            {resetPassword.error.message}
            {linkInvalid && (
              <>
                {' '}
                <Link to="/reset">Request a new link</Link>
              </>
            )}
          </p>
        )}
        <button
          type="submit"
          className="btn btn-primary auth-submit"
          disabled={resetPassword.isPending}
        >
          Save password
        </button>
        <p className="auth-foot fg3">Saving signs you out on other devices.</p>
      </form>
    </AuthLayout>
  );
}

import { AppError } from '../../lib/errors.js';

export const googleUnavailable = () =>
  new AppError(
    502,
    'google_unavailable',
    'Google didn’t answer. Try again in a minute.',
  );

export const googleOauthFailed = () =>
  new AppError(
    400,
    'google_oauth_failed',
    'Google didn’t confirm the sign-in. Try signing in with Google again.',
  );

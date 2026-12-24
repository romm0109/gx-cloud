import { compute } from './compute.js';
import { expiry } from './expiry.js';
import { githubHold, githubReminders } from './github-hold.js';
import { reminders } from './reminders.js';
import { signIn, signInLink } from './sign-in.js';
import type { DeadlineChecker } from './types.js';

export type { DeadlineChecker } from './types.js';

/**
 * Every deadline `check_deadlines` handles, in order. Reminders run before expiry so a
 * question never gets a reminder after it expired. More checkers are appended here
 * without touching the others.
 */
export const checkers: DeadlineChecker[] = [
  reminders,
  expiry,
  signIn,
  signInLink,
  compute,
  githubReminders,
  githubHold,
];

import { randomBytes } from 'node:crypto';
import { test as base } from '@playwright/test';
import { SEEDED_REPOS, startStack, type Stack } from './stack.js';

export const GATE_MESSAGE =
  'Set GX_E2E=1 to run the e2e suite (see apps/e2e/README.md)';

/** A gx user for one test, with its own fake GitHub account (push access to the seeded repos). */
export interface E2EUser {
  email: string;
  password: string;
  githubLogin: string;
  githubToken: string;
}

let users = 0;
let clients = 0;

/** A fresh user: nobody has signed up with this email, and its GitHub account is linked to nobody. */
export function newUser(stack: Stack): E2EUser {
  const n = ++users;
  const tag = `${process.pid}${n}${randomBytes(3).toString('hex')}`;
  const githubLogin = `e2e-${tag}`;
  const githubToken = `gho_e2e_${tag}_${randomBytes(8).toString('hex')}`;
  stack.github.addUser({ id: 500_000 + process.pid * 100 + n, login: githubLogin, token: githubToken });
  for (const repo of SEEDED_REPOS) stack.github.setAccess(repo, githubLogin, 'push');
  // The next "Connect GitHub" signs in as this account.
  stack.github.nextAuthorizeAs(githubLogin);
  return {
    email: `e2e-${tag}@example.test`,
    password: `e2e-password-${tag}`,
    githubLogin,
    githubToken,
  };
}

/**
 * Playwright's `test` with a `stack` per worker (started on first use, so a skipped file starts
 * nothing) and a fresh `user` per test. A failed test prints where the logs are.
 */
export const test = base.extend<{ user: E2EUser; logsOnFailure: void }, { stack: Stack }>({
  stack: [
    async ({}, use) => {
      const stack = await startStack();
      try {
        await use(stack);
      } finally {
        await stack.stop();
      }
    },
    { scope: 'worker', timeout: 5 * 60_000 },
  ],
  // Pages open on this stack's dashboard.
  baseURL: async ({ stack }, use) => {
    await use(stack.baseURL);
  },
  user: async ({ stack }, use) => {
    await use(newUser(stack));
  },
  // Each test is its own client address (the stack trusts `fly-client-ip`), so the server's
  // per-address rate limits don't carry over from one test to the next.
  extraHTTPHeaders: async ({}, use) => {
    const n = ++clients;
    await use({ 'fly-client-ip': `10.${process.pid % 250}.${Math.floor(n / 250) % 250}.${(n % 250) + 1}` });
  },
  logsOnFailure: [
    async ({ stack }, use, testInfo) => {
      await use();
      if (testInfo.status !== testInfo.expectedStatus)
        console.log(`\n${testInfo.title} failed. Logs:\n${stack.logHints()}\n`);
    },
    { auto: true },
  ],
});

/** Every spec file calls this first: without `GX_E2E=1` every test in the file is skipped. */
export function gate(): void {
  test.skip(!process.env.GX_E2E, GATE_MESSAGE);
}

export { expect } from '@playwright/test';

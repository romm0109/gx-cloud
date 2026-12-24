import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ACTIVE_RUN_STATUSES } from '@graph-execution-cloud/contracts';
import { runRepos, runs, sliceRepos, slices } from '@graph-execution-cloud/db';
import { test as base, expect, type Browser } from '@playwright/test';
import { eq } from 'drizzle-orm';
import { runUuid } from '../db.js';
import type { E2EUser } from '../gate.js';
import { NewRunPage, OnboardingPage, SignUpPage, type StartRunOptions } from '../pages/index.js';
import { REPO_ROOT } from '../stack.js';
import { realEnv, type RealEnv } from './env.js';
import { startRealStack, type RealStack } from './stack.js';

/** GitHub's sign-in cookies, kept between runs so the owner signs in on the first run only. */
export const GITHUB_AUTH_FILE = join(REPO_ROOT, 'apps/e2e/.auth/github.json');

const MIN = 60_000;
/** How long the owner has to sign in to GitHub (first run) or paste a Claude sign-in code. */
export const OWNER_WAIT = 10 * MIN;

/** The one gx user of the worker: the owner's GitHub account can link to one gx user only. */
export interface RealAccount extends Pick<E2EUser, 'email' | 'password'> {
  apiKey: string;
}

interface StartedRun {
  runId: string;
  startedAt: Date;
}

const isGitHubOrigin = (origin: string) => /(^|\.)github\.com$/.test(new URL(origin).hostname);

/** Signs up, connects GitHub (waiting for the owner when GitHub asks), picks both repos, creates the API key and saves the Anthropic key. */
async function onboardOwner(browser: Browser, stack: RealStack, env: RealEnv): Promise<RealAccount> {
  const tag = `${Date.now()}${randomBytes(3).toString('hex')}`;
  const account = { email: `e2e-real-${tag}@example.test`, password: `e2e-password-${tag}` };
  const context = await browser.newContext({
    baseURL: stack.baseURL,
    storageState: existsSync(GITHUB_AUTH_FILE) ? GITHUB_AUTH_FILE : undefined,
  });
  try {
    const page = await context.newPage();
    await new SignUpPage(page, stack).signUp({ ...account, githubLogin: '', githubToken: '' });
    const onboarding = new OnboardingPage(page);
    await onboarding.goto();
    console.log('Connect GitHub: sign in and approve the OAuth app in the browser if GitHub asks.');
    await onboarding.connectGitHub([env.repo, env.repo2], { timeout: OWNER_WAIT });

    // Only github.com's cookies and origins: the dashboard's session isn't kept.
    const state = await context.storageState();
    mkdirSync(dirname(GITHUB_AUTH_FILE), { recursive: true });
    writeFileSync(
      GITHUB_AUTH_FILE,
      JSON.stringify(
        {
          cookies: state.cookies.filter((c) => /(^|\.)github\.com$/.test(c.domain.replace(/^\./, ''))),
          origins: state.origins.filter((o) => isGitHubOrigin(o.origin)),
        },
        null,
        2,
      ),
    );

    const apiKey = await onboarding.createApiKey();
    await onboarding.saveAnthropicKey(env.anthropicApiKey);
    return { ...account, apiKey };
  } finally {
    await context.close();
  }
}

// ── cleanup ──────────────────────────────────────────────────

interface OpenedPr {
  repo: string;
  number: number | null;
  head: string;
}

async function gh(token: string, method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

/** The branches and PRs the run's rows name (the run's own, and every slice's). */
async function prsFromDb(stack: RealStack, runId: string): Promise<OpenedPr[]> {
  const id = runUuid(runId);
  const own = await stack.db
    .select({ repo: runRepos.fullName, number: runRepos.prNumber, head: runRepos.headBranch })
    .from(runRepos)
    .where(eq(runRepos.runId, id));
  const sliced = await stack.db
    .select({ repo: runRepos.fullName, number: sliceRepos.prNumber, head: sliceRepos.headBranch })
    .from(sliceRepos)
    .innerJoin(slices, eq(slices.id, sliceRepos.sliceId))
    .innerJoin(runRepos, eq(runRepos.id, sliceRepos.runRepoId))
    .where(eq(slices.runId, id));
  return [...own, ...sliced];
}

/** Fallback: the open `gx/` PRs of both repos created since the test started. */
async function prsFromGitHub(token: string, repos: string[], since: Date): Promise<OpenedPr[]> {
  const out: OpenedPr[] = [];
  for (const repo of repos) {
    const res = await gh(token, 'GET', `/repos/${repo}/pulls?state=open&per_page=100`);
    if (!res.ok) throw new Error(`GET ${repo} pulls: ${res.status}`);
    const pulls = (await res.json()) as Array<{ number: number; created_at: string; head: { ref: string } }>;
    for (const p of pulls)
      if (p.head.ref.startsWith('gx/') && new Date(p.created_at) >= since)
        out.push({ repo, number: p.number, head: p.head.ref });
  }
  return out;
}

const ACTIVE = new Set<string>(ACTIVE_RUN_STATUSES);

/**
 * Closes the PRs the run opened and deletes their `gx/` branches. Never throws: every failure is a
 * warning. A run still going is cancelled first, so it doesn't open PRs after the cleanup.
 */
async function cleanUpRun(stack: RealStack, account: RealAccount, env: RealEnv, started: StartedRun): Promise<void> {
  const warn = (what: string, err: unknown) =>
    console.warn(`cleanup of ${started.runId}: ${what}: ${err instanceof Error ? err.message : String(err)}`);

  try {
    const [row] = await stack.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runUuid(started.runId)));
    if (row && (ACTIVE.has(row.status) || row.status === 'waiting_for_github')) {
      const { error } = await new NewRunPage(stack, account.apiKey).tool('cancel_run', { runId: started.runId });
      if (error) warn('cancel_run', error.message);
      // Cancelling publishes finished work; wait for it to end so its PRs are in the rows.
      const deadline = Date.now() + 3 * MIN;
      while (Date.now() < deadline) {
        const [now] = await stack.db.select({ status: runs.status }).from(runs).where(eq(runs.id, runUuid(started.runId)));
        if (!now || !ACTIVE.has(now.status)) break;
        await new Promise((r) => setTimeout(r, 2_000));
      }
    }
  } catch (err) {
    warn('cancelling the run', err);
  }

  let token: string;
  try {
    token = await stack.githubToken(account.email);
  } catch (err) {
    warn('reading the GitHub token', err);
    return;
  }

  let prs: OpenedPr[] = [];
  try {
    prs = await prsFromDb(stack, started.runId);
  } catch (err) {
    warn('reading the run’s PRs', err);
  }
  if (!prs.some((p) => p.number !== null)) {
    try {
      prs.push(...(await prsFromGitHub(token, [env.repo, env.repo2], started.startedAt)));
    } catch (err) {
      warn('listing open PRs', err);
    }
  }

  const done = new Set<string>();
  for (const pr of prs) {
    const key = `${pr.repo}#${pr.number}#${pr.head}`;
    if (done.has(key)) continue;
    done.add(key);
    if (pr.number !== null) {
      try {
        const res = await gh(token, 'PATCH', `/repos/${pr.repo}/pulls/${pr.number}`, { state: 'closed' });
        if (!res.ok) warn(`closing ${pr.repo}#${pr.number}`, `${res.status} ${await res.text()}`);
      } catch (err) {
        warn(`closing ${pr.repo}#${pr.number}`, err);
      }
    }
    if (pr.head.startsWith('gx/')) {
      try {
        const res = await gh(token, 'DELETE', `/repos/${pr.repo}/git/refs/heads/${pr.head}`);
        // 422: the branch was never pushed, or is already gone.
        if (!res.ok && res.status !== 422 && res.status !== 404)
          warn(`deleting ${pr.repo}:${pr.head}`, `${res.status} ${await res.text()}`);
      } catch (err) {
        warn(`deleting ${pr.repo}:${pr.head}`, err);
      }
    }
  }
}

// ── the fixture ──────────────────────────────────────────────

/**
 * Playwright's `test` for the real tier: a real stack and one onboarded gx user per worker (both
 * started on first use, so a skipped file starts nothing). Each test's `page` is logged in as that
 * user; `startRun` starts a run and its PRs are closed after the test, whether it passed or not.
 */
export const test = base.extend<
  {
    account: RealAccount;
    startRun: (opts: StartRunOptions) => Promise<string>;
    logsOnFailure: void;
  },
  { env: RealEnv; stack: RealStack; owner: RealAccount }
>({
  env: [
    async ({}, use) => {
      await use(realEnv());
    },
    { scope: 'worker' },
  ],
  stack: [
    async ({}, use) => {
      const stack = await startRealStack();
      try {
        await use(stack);
      } finally {
        await stack.stop();
      }
    },
    { scope: 'worker', timeout: 5 * MIN },
  ],
  owner: [
    async ({ browser, stack, env }, use) => {
      await use(await onboardOwner(browser, stack, env));
    },
    { scope: 'worker', timeout: OWNER_WAIT + 5 * MIN },
  ],
  baseURL: async ({ stack }, use) => {
    await use(stack.baseURL);
  },
  // Auto: every test's page is logged in as the worker's user.
  account: [
    async ({ page, stack, owner }, use) => {
      await new SignUpPage(page, stack).logIn({ ...owner, githubLogin: '', githubToken: '' });
      await use(owner);
    },
    { auto: true },
  ],
  startRun: async ({ stack, account, env }, use) => {
    const started: StartedRun[] = [];
    await use(async (opts) => {
      const startedAt = new Date(Date.now() - 5_000);
      const runId = await new NewRunPage(stack, account.apiKey).start(opts);
      started.push({ runId, startedAt });
      return runId;
    });
    for (const run of started) await cleanUpRun(stack, account, env, run).catch(() => {});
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

export { expect };

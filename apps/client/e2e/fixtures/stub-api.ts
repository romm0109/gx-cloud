import type { Page, Route } from '@playwright/test';
import { me } from './long-content';

const json = (body: unknown, status = 200) => ({
  status,
  contentType: 'application/json',
  body: JSON.stringify(body),
});

const limits = {
  activeRuns: 1,
  reposPerRun: 2,
  agentsAtOnce: 2,
  answerWindowMinutes: 30,
};

/** Default bodies by path (under `/api/v1`). */
export const defaultBodies: Record<string, unknown> = {
  '/me': me,
  '/runs': { runs: [] },
  '/notifications': { items: [], unreadCount: 2, nextBefore: null },
  '/usage': {
    hours: {
      grantedMs: 36_000_000,
      usedMs: 0,
      leftMs: 36_000_000,
      trial: 'active',
      onTrial: true,
      activeRuns: [],
    },
    limits,
    grants: [],
    entries: [],
    hasMoreEntries: false,
    contactEmail: 'graphexecution@gmail.com',
  },
  '/settings': {
    defaultProvider: 'claude',
    models: {
      claude: { strong: 'claude-opus-5-5', light: 'claude-sonnet-5-5' },
      codex: { strong: 'gpt-6.2-sol', light: 'gpt-6-luna' },
    },
    defaultAutonomy: 'ask',
    defaultTaskApproval: false,
    slicePrs: true,
    prSize: 'bigger',
    timezone: 'UTC',
    features: { slack: false, codex: false },
  },
  '/onboarding': {
    github: { connected: true, login: 'e2e', revoked: false, repos: ['e2e/app'], repoCount: 1 },
    apiKeys: { count: 1 },
    agentConnected: true,
    claudeAccess: 'api_key',
    done: true,
  },
};

/**
 * Stubs `/api/v1/**`. `overrides` maps a path under `/api/v1` (like `/runs`) to a
 * body, or to a function that answers the route itself. Anything unlisted answers 404.
 */
export async function stubApi(
  page: Page,
  overrides: Record<string, unknown | ((route: Route) => unknown)> = {},
): Promise<void> {
  const bodies = { ...defaultBodies, ...overrides };
  await page.route('**/api/v1/**', (route) => {
    const path = new URL(route.request().url()).pathname.replace(/^\/api\/v1/, '');
    const hit = bodies[path];
    if (hit === undefined)
      return route.fulfill(json({ error: { code: 'not_found', message: 'Not found' } }, 404));
    return route.fulfill(json(typeof hit === 'function' ? hit(route) : hit));
  });
}

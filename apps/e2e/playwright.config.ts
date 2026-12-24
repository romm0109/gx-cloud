import { defineConfig, devices } from '@playwright/test';

// Workers import the workspace packages' TypeScript sources (`pnpm e2e` sets this too).
if (!process.env.NODE_OPTIONS?.includes('@graph-execution-cloud/source'))
  process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ''} --conditions=@graph-execution-cloud/source`.trim();

const MIN = 60_000;

/**
 * The e2e suite (apps/e2e/README.md). Every test skips unless `GX_E2E=1` (`src/gate.ts`).
 * - `fake`: every scenario, against a stack each worker starts itself (`src/stack.ts`).
 * - `real`: the happy paths against real GitHub, Claude and Docker; the owner runs it by hand.
 */
export default defineConfig({
  testDir: './src',
  testMatch: '**/*.e2e.ts',
  // One embedded Postgres with a migrated template database, only when GX_E2E is set.
  globalSetup: './src/global-setup.ts',
  fullyParallel: false,
  workers: Number(process.env.GX_E2E_WORKERS) || 2,
  retries: 0,
  reporter: 'list',
  use: {
    ...devices['Desktop Chrome'],
    trace: process.env.GX_E2E_TRACE === '1' ? 'retain-on-failure' : 'off',
  },
  expect: { timeout: 30_000 },
  projects: [
    {
      name: 'fake',
      testDir: './src/fake',
      // A one-slice run takes about a minute; scenarios with restarts and recoveries take longer.
      timeout: 5 * MIN,
    },
    {
      name: 'real',
      testDir: './src/real',
      timeout: 60 * MIN,
      retries: 0,
      use: { ...devices['Desktop Chrome'], headless: false },
    },
  ],
});

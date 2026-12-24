import { defineConfig } from 'vitest/config';

// Load the workspace packages from their TypeScript sources, so tests need no build first.
const fromSource = {
  resolve: {
    conditions: ['@graph-execution-cloud/source', 'node', 'development|production'],
  },
};

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/apps/server',
  ssr: fromSource,
  // Vitest loads `globalSetup` in its own `__vitest__` environment.
  environments: { __vitest__: fromSource },
  test: {
    name: 'server',
    watch: false,
    globals: true,
    environment: 'node',
    env: { NODE_ENV: 'test' },
    include: ['{src,test}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}'],
    globalSetup: ['./test/global-setup.ts'],
    // A hanging test fails fast: a hook that never resolves gives up after 20s, not 60s.
    testTimeout: 15_000,
    hookTimeout: 20_000,
    pool: 'forks',
    reporters: ['default'],
    coverage: {
      reportsDirectory: './test-output/vitest/coverage',
      provider: 'v8' as const,
    },
  },
}));

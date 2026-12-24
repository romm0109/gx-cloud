import { defineConfig } from 'vitest/config';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/apps/runner',
  // Load the workspace packages from their TypeScript sources, so tests need no build first.
  ssr: {
    resolve: {
      conditions: ['@graph-execution-cloud/source', 'node', 'development|production'],
    },
  },
  test: {
    name: 'runner',
    watch: false,
    globals: true,
    environment: 'node',
    env: { NODE_ENV: 'test' },
    include: [
      'src/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts}',
    ],
    testTimeout: 30_000,
    reporters: ['default'],
    coverage: {
      reportsDirectory: './test-output/vitest/coverage',
      provider: 'v8' as const,
    },
  },
}));

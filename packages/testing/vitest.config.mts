import { defineConfig } from 'vitest/config';

export default defineConfig(() => ({
  root: import.meta.dirname,
  cacheDir: '../../node_modules/.vite/packages/testing',
  // Load the workspace packages from their TypeScript sources, so tests need no build first.
  ssr: {
    resolve: {
      conditions: ['@graph-execution-cloud/source', 'node', 'development|production'],
    },
  },
  test: {
    name: 'testing',
    watch: false,
    globals: true,
    environment: 'node',
    include: ['{src,tests}/**/*.{test,spec}.{js,mjs,cjs,ts,mts,cts,jsx,tsx}'],
    reporters: ['default'],
    coverage: {
      reportsDirectory: './test-output/vitest/coverage',
      provider: 'v8' as const,
    },
  },
}));

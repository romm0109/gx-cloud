/// <reference types="vitest/config" />
import { defaultClientConditions, defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// `GX_DEV_API_URL`: the server the dev server proxies to (the e2e suite starts its own).
const API = process.env.GX_DEV_API_URL ?? 'http://localhost:3000';

export default defineConfig({
  plugins: [react()],
  resolve: {
    // Use the workspace packages' TypeScript sources directly, without a build.
    conditions: ['@graph-execution-cloud/source', ...defaultClientConditions],
  },
  server: {
    port: 4200,
    // IPv4 loopback, not `localhost` (macOS gives [::1]): docker sandboxes reach it as
    // host.docker.internal, which Docker Desktop forwards to 127.0.0.1 only.
    host: '127.0.0.1',
    allowedHosts: ['host.docker.internal'],
    proxy: {
      '/api': {
        target: API,
        changeOrigin: false,
        // Pass the run stream (server-sent events) through unbuffered.
        configure: (proxy) =>
          proxy.on('proxyRes', (res) => {
            if (res.headers['content-type']?.startsWith('text/event-stream'))
              res.headers['x-accel-buffering'] = 'no';
          }),
      },
      '/mcp': { target: API, changeOrigin: false },
      // The OAuth server for MCP connectors and its discovery documents.
      '/oidc': { target: API, changeOrigin: false },
      '/.well-known': { target: API, changeOrigin: false },
      '/storage': { target: API, changeOrigin: false },
      // The demo GIF's public URL, which PR descriptions embed.
      '/media': { target: API, changeOrigin: false },
      // The runner calls PUBLIC_API_URL, which is this dev server when GITHUB_MODE=real.
      '/runner': { target: API, changeOrigin: false },
      // The /gx-prd skill files: the install command builds its URL from this origin in dev.
      '/skills': { target: API, changeOrigin: false },
    },
  },
  test: {
    name: 'client',
    environment: 'jsdom',
    // React's test helpers need its development build, whatever the shell's NODE_ENV.
    env: { NODE_ENV: 'test' },
    globals: true,
    watch: false,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.spec.{ts,tsx}'],
  },
});

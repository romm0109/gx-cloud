import { defineConfig, devices } from '@playwright/test';

const PORT = 4210;

/**
 * Posture viewports. These sizes are test fixtures, taken from secondary
 * sources about Safari 27.1, not device facts. The breakpoints (600 px, and 840 px of content width)
 * don't depend on exact Duo sizes. The center line is `viewport.width / 2`,
 * so read `page.viewportSize()` instead of hard-coding 334/475.
 */
const POSTURES = [
  { name: 'iphone-se', width: 375, height: 667, touch: true },
  { name: 'iphone', width: 393, height: 852, touch: true },
  { name: 'duo-closed', width: 382, height: 830, touch: true },
  { name: 'duo-open-portrait', width: 669, height: 951, touch: true },
  { name: 'duo-open-landscape', width: 951, height: 669, touch: true },
  { name: 'iphone-landscape', width: 852, height: 393, touch: true },
  { name: 'desktop', width: 1280, height: 800, touch: false },
];

export default defineConfig({
  testDir: './e2e',
  reporter: 'list',
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    viewport: { width: 375, height: 800 },
    // These specs measure where things sit. The page's entrance animation (`settle` in
    // global.css) slides it up for about half a second, so two boxes read a moment apart
    // disagree. With reduced motion the animations are off and the page is still.
    contextOptions: { reducedMotion: 'reduce' },
  },
  projects: [
    {
      name: 'default',
      testMatch: '*.spec.ts',
      testIgnore: 'adaptive-layout.spec.ts',
      use: { ...devices['Desktop Chrome'], viewport: { width: 375, height: 800 }, deviceScaleFactor: 1 },
    },
    ...POSTURES.map((p) => ({
      name: p.name,
      testMatch: 'adaptive-layout.spec.ts',
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: p.width, height: p.height },
        deviceScaleFactor: 1,
        hasTouch: p.touch,
        isMobile: p.touch,
      },
    })),
  ],
  webServer: {
    command: `pnpm exec vite --port ${PORT} --strictPort`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
  },
});

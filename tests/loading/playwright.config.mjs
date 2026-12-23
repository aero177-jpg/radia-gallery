import { defineConfig } from '@playwright/test';

const PORT = 5197;

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.mjs',
  outputDir: '../../.cache/loading/test-results',
  // Tests use mock collections and check state, not timing, so they can overlap.
  workers: 3,
  fullyParallel: true,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: process.env.REGRESS_CHANNEL || 'msedge',
    viewport: { width: 900, height: 600 },
    serviceWorkers: 'block',
  },
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    reuseExistingServer: false,
    cwd: '../..',
  },
});

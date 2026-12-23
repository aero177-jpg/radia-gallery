import { defineConfig } from '@playwright/test';

const PORT = 5198;

export default defineConfig({
  testDir: '.',
  testMatch: '*.spec.mjs',
  outputDir: '../../.cache/sync/test-results',
  // Each test has its own browser context and mocked Drive, so they can overlap.
  workers: 3,
  fullyParallel: true,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: [['list']],
  use: {
    baseURL: `http://localhost:${PORT}`,
    channel: process.env.REGRESS_CHANNEL || 'msedge',
    viewport: { width: 1100, height: 900 },
    serviceWorkers: 'block',
  },
  webServer: {
    command: `npx vite --port ${PORT} --strictPort`,
    url: `http://localhost:${PORT}`,
    // Never reuse a server that may lack the test client ID.
    reuseExistingServer: false,
    env: { VITE_GOOGLE_CLIENT_ID: 'test-client-id' },
    cwd: '../..',
  },
});

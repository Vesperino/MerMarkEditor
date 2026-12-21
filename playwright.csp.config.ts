import { defineConfig, devices } from '@playwright/test';

// End-to-end checks against the production build, served with the app's
// Content-Security-Policy. Run: pnpm test:e2e:csp
export default defineConfig({
  testDir: './tests/e2e/csp',
  timeout: 60_000,
  expect: { timeout: 8_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: 'list',
  use: { baseURL: 'http://localhost:1421' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: {
    command: 'pnpm vite build && pnpm vite preview --config vite.csp.config.ts',
    url: 'http://localhost:1421',
    reuseExistingServer: false,
    timeout: 240_000,
  },
});

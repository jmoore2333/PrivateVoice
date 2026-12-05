import { defineConfig, devices } from '@playwright/test';

/**
 * Dev-server port. 1420 is what Tauri expects, so it stays the default.
 * PLAYWRIGHT_PORT lets a second checkout run its own suite without reusing
 * (and silently testing) another checkout's dev server on 1420.
 */
const PORT = Number(process.env.PLAYWRIGHT_PORT ?? 1420);
const BASE_URL = `http://localhost:${PORT}`;

/**
 * Playwright configuration for PrivateVoice E2E tests.
 * @see https://playwright.dev/docs/test-configuration
 */
export default defineConfig({
  testDir: './e2e',

  /* Run tests in files in parallel */
  fullyParallel: true,

  /* Fail the build on CI if you accidentally left test.only in the source code */
  forbidOnly: !!process.env.CI,

  /* Retry on CI only */
  retries: process.env.CI ? 2 : 0,

  /* Opt out of parallel tests on CI */
  workers: process.env.CI ? 1 : undefined,

  /* Reporter to use */
  reporter: 'html',

  /* Shared settings for all the projects below */
  use: {
    /* Base URL to use in actions like `await page.goto('/')` */
    baseURL: BASE_URL,

    /* Collect trace when retrying the failed test */
    trace: 'on-first-retry',
  },

  /* Configure projects for major browsers */
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],

  /* Run your local dev server before starting the tests */
  webServer: {
    command: PORT === 1420 ? 'pnpm dev' : `pnpm dev --port ${PORT}`,
    url: BASE_URL,
    reuseExistingServer: !process.env.CI,
    timeout: 120 * 1000,
  },
});

import { defineConfig, devices } from '@playwright/test';
import dotenv from 'dotenv';
import path from 'path';

/**
 * Precedence: `.env` first (shared infra: Supabase project, keys), `.env.e2e`
 * second (E2E-only extras). dotenv never overrides an already-set key, so a
 * value present in the process environment (CI secrets) wins over both files.
 */
dotenv.config({ path: path.resolve(__dirname, '.env') });
dotenv.config({ path: path.resolve(__dirname, '.env.e2e') });

const baseURL = process.env.E2E_BASE_URL?.trim() || 'http://localhost:3000';
const isCI = Boolean(process.env.CI);
// CI tests the production build (the artifact that ships); local runs use dev.
const useProdServer = isCI || process.env.E2E_WEB_SERVER === 'prod';

/**
 * The E2E suite authenticates with real sessions (login form or role-scoped
 * tokens minted against the same contract as src/lib/auth.ts). It never uses
 * the dev-only E2E_MODE admin bypass, so it stays off — and in a production
 * build E2E_MODE=true would make the admin proxy return 500.
 */
const webServerEnv: Record<string, string> = {
  E2E_MODE: 'false',
  E2E_ALLOWED: 'false',
  NEXT_PUBLIC_ENABLE_COD: 'true',
  NEXT_PUBLIC_RESTO_APP_URL: baseURL,
  // Production builds fail closed when the license service is not configured.
  // E2E targets a test clone without central-license secrets, so opt out.
  LICENSE_ALLOW_UNCONFIGURED: 'true',
  ...(useProdServer ? { NODE_ENV: 'production' } : {}),
};

export default defineConfig({
  testDir: './src/tests/e2e',
  testMatch: '**/*.spec.ts',
  // One shared database + one app server: tests are serial and clean up their
  // own rows, so another worker's orders can never leak into a payment assertion.
  fullyParallel: false,
  workers: 1,
  forbidOnly: isCI,
  retries: isCI ? 2 : 0,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  reporter: [['list'], ['html', { open: 'never' }]],
  use: {
    baseURL,
    actionTimeout: 15_000,
    navigationTimeout: 30_000,
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: isCI ? 'retain-on-failure' : 'off',
  },
  projects: [
    {
      name: 'chromium',
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  webServer: {
    command: useProdServer ? 'npm run build && npm run start' : 'npm run dev',
    url: baseURL,
    timeout: 300_000,
    reuseExistingServer: !isCI && process.env.E2E_REUSE_SERVER !== 'false',
    env: webServerEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  },
});

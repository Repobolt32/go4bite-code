import { defineConfig, devices } from '@playwright/test';
import baseConfig from './playwright.config';

/**
 * PR smoke gate: the online money path plus the surfaces a release can break.
 * Serial, one server, no license drill / keyless servers — those belong to the
 * nightly full suite.
 */
export default defineConfig({
  ...baseConfig,
  fullyParallel: false,
  workers: 1,
  projects: [
    {
      name: 'smoke',
      testDir: '.',
      testIgnore: [
        '**/.worktrees/**',
        '**/node_modules/**',
        '**/.next*/**',
        '**/release/**',
        '**/android/**',
        '**/electron/**',
        '**/test-results/**',
        '**/playwright-report/**',
      ],
      testMatch: [
        'src/tests/e2e/online-money-path.spec.ts',
        'src/tests/e2e/cancel-refund.spec.ts',
        'src/tests/e2e/checkout-fee-display.spec.ts',
        'src/tests/e2e/release-window.spec.ts',
        'src/tests/e2e/owner-rider-smoke.spec.ts',
      ],
      use: { ...devices['Desktop Chrome'] },
    },
  ],
  // Only the app server: the keyless and license-drill servers are nightly
  // concerns and add ~2-4 min of cold compile to every PR run.
  webServer: [
    {
      command: 'npm run dev -- -p 3000',
      url: 'http://localhost:3000',
      timeout: 120 * 1000,
      reuseExistingServer: true,
      env: {
        E2E_MODE: 'true',
        E2E_ALLOWED: 'true',
        E2E_VERIFICATION_SECRET: process.env.E2E_VERIFICATION_SECRET || '',
        ADMIN_PASSWORD: process.env.ADMIN_PASSWORD || '',
        JWT_SECRET: process.env.JWT_SECRET || '',
        GOOGLE_MAPS_API_KEY: process.env.GOOGLE_MAPS_API_KEY || '',
        NEXT_PUBLIC_ENABLE_COD: 'true',
        NEXT_PUBLIC_RESTO_APP_URL: 'http://localhost:3000',
      },
      stdout: 'pipe',
      stderr: 'pipe',
    },
  ],
});

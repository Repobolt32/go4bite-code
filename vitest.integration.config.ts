import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config();

// Integration tests must prove real Server Actions, RLS and DB rules against a
// dedicated hosted test Supabase project. Fail at config load instead of
// letting suites silently skip when the DB is unconfigured.
function assertIntegrationEnv(): void {
  const hasAnonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY?.trim() ||
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY?.trim();
  const hasSecretKey =
    process.env.SUPABASE_SECRET_KEY?.trim() ||
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  const required: Array<[string, string]> = [
    ['NEXT_PUBLIC_SUPABASE_URL', process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() ?? ''],
    ['NEXT_PUBLIC_SUPABASE_ANON_KEY or NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY', hasAnonKey ?? ''],
    ['SUPABASE_SECRET_KEY or SUPABASE_SERVICE_ROLE_KEY', hasSecretKey ?? ''],
    ['SUPABASE_DB_URL', process.env.SUPABASE_DB_URL?.trim() ?? ''],
  ];
  const missing = required.filter(([, value]) => !value).map(([name]) => name);
  const placeholders = required
    .filter(([, value]) => /your-project|your-db-password|test\.supabase\.co/i.test(value))
    .map(([name]) => name);
  if (missing.length > 0 || placeholders.length > 0) {
    const details = [
      missing.length > 0 ? `Missing: ${missing.join(', ')}` : '',
      placeholders.length > 0 ? `Placeholder values in: ${placeholders.join(', ')}` : '',
    ]
      .filter(Boolean)
      .join('; ');
    throw new Error(
      `Integration tests require a dedicated hosted test Supabase project. ${details}. ` +
        'Set the test-project env values before running the integration suite.',
    );
  }
}

assertIntegrationEnv();

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'node',
    fileParallelism: false,
    setupFiles: ['./src/tests/setup.ts'],
    globals: true,
    clearMocks: true,
    include: ['src/tests/integration/**/*'],
    exclude: [
      ...configDefaults.exclude,
      '**/*-helpers.ts',
      '**/src/tests/e2e/**',
      '**/src/tests/unit/**',
      'tests/**',
      '.chrome-profile/**',
      '.chrome-profile-headful/**'
    ],
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
});

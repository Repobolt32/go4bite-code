import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockFrom: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.mockFrom },
}));

import { batchingEnabledFromRow, isAutomaticBatchingEnabled } from '@/lib/batchingConfig';

function programSettings(result: { data: unknown; error: unknown }) {
  mocks.mockFrom.mockReturnValue({
    select: () => ({
      eq: () => ({
        maybeSingle: () => Promise.resolve(result),
      }),
    }),
  });
}

describe('batching config', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('treats a stored true value as enabled', () => {
    expect(batchingEnabledFromRow({ batching_enabled: true })).toBe(true);
  });

  it('treats a stored false value as disabled', () => {
    expect(batchingEnabledFromRow({ batching_enabled: false })).toBe(false);
  });

  it('treats missing rows and null/non-boolean flags as enabled', () => {
    expect(batchingEnabledFromRow(null)).toBe(true);
    expect(batchingEnabledFromRow(undefined)).toBe(true);
    expect(batchingEnabledFromRow({})).toBe(true);
    expect(batchingEnabledFromRow({ batching_enabled: null })).toBe(true);
    expect(batchingEnabledFromRow({ batching_enabled: 'false' })).toBe(true);
  });

  it('reads the global row fresh and returns false when switched off', async () => {
    programSettings({ data: { batching_enabled: false }, error: null });
    await expect(isAutomaticBatchingEnabled()).resolves.toBe(false);
    expect(mocks.mockFrom).toHaveBeenCalledWith('app_settings');
  });

  it('returns enabled when the global row is missing, the flag is null, or the read fails', async () => {
    programSettings({ data: null, error: null });
    await expect(isAutomaticBatchingEnabled()).resolves.toBe(true);

    programSettings({ data: { batching_enabled: null }, error: null });
    await expect(isAutomaticBatchingEnabled()).resolves.toBe(true);

    programSettings({ data: null, error: { message: 'db unavailable' } });
    await expect(isAutomaticBatchingEnabled()).resolves.toBe(true);
  });
});

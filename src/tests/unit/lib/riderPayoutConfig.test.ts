import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockMaybeSingle: vi.fn(),
  mockEq: vi.fn(),
  mockSelect: vi.fn(),
  mockFrom: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.mockFrom },
}));

vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), log: vi.fn() },
}));

import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import { DEFAULT_RIDER_PAYOUT } from '@/lib/riderPayout';
import { logger } from '@/lib/logger';

describe('getRiderPayoutConfig', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockFrom.mockReturnValue({ select: mocks.mockSelect });
    mocks.mockSelect.mockReturnValue({ eq: mocks.mockEq });
    mocks.mockEq.mockReturnValue({ maybeSingle: mocks.mockMaybeSingle });
  });

  it('reads the unified and return pay columns from app_settings id=global', async () => {
    mocks.mockMaybeSingle.mockResolvedValue({
      data: {
        delivery_flat_upto_2_km: 25,
        delivery_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 5,
      },
      error: null,
    });

    await expect(getRiderPayoutConfig()).resolves.toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: true,
      returnPayPerKm: 5,
    });
    expect(mocks.mockFrom).toHaveBeenCalledWith('app_settings');
    expect(mocks.mockSelect).toHaveBeenCalledWith(
      'delivery_flat_upto_2_km, delivery_per_km_above_2, return_pay_enabled, return_pay_per_km',
    );
    expect(mocks.mockEq).toHaveBeenCalledWith('id', 'global');
  });

  it('falls back safely to return pay off when return pay rate is invalid', async () => {
    mocks.mockMaybeSingle.mockResolvedValue({
      data: {
        delivery_flat_upto_2_km: 25,
        delivery_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 0,
      },
      error: null,
    });

    await expect(getRiderPayoutConfig()).resolves.toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: false,
      returnPayPerKm: 3,
    });
  });

  it('falls back to defaults on a read error', async () => {
    mocks.mockMaybeSingle.mockResolvedValue({ data: null, error: { message: 'boom' } });

    await expect(getRiderPayoutConfig()).resolves.toEqual(DEFAULT_RIDER_PAYOUT);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('falls back to defaults on invalid stored values', async () => {
    mocks.mockMaybeSingle.mockResolvedValue({
      data: { delivery_flat_upto_2_km: 30, delivery_per_km_above_2: 10 },
      error: null,
    });

    await expect(getRiderPayoutConfig()).resolves.toEqual(DEFAULT_RIDER_PAYOUT);
  });

  it('falls back to defaults when the query throws', async () => {
    mocks.mockMaybeSingle.mockRejectedValue(new Error('network'));

    await expect(getRiderPayoutConfig()).resolves.toEqual(DEFAULT_RIDER_PAYOUT);
  });
});

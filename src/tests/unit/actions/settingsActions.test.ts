import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockEq: vi.fn(),
  mockSelect: vi.fn(),
  mockSingle: vi.fn(),
  mockUpdate: vi.fn(),
  mockFrom: vi.fn(),
  mockHeaders: vi.fn(),
  mockRateLimit: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    from: mocks.mockFrom,
  },
}));

vi.mock('next/headers', () => ({
  headers: mocks.mockHeaders,
}));

vi.mock('@/lib/rateLimit', () => ({
  rateLimit: mocks.mockRateLimit,
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: vi.fn(),
}));

import { getAppSettings, updateAppSettings } from '@/app/actions/settingsActions';
import { verifyAdminSession } from '@/lib/auth';
import { revalidatePath, revalidateTag } from 'next/cache';

describe('settingsActions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const chain = {
      select: mocks.mockSelect,
      eq: mocks.mockEq,
      single: mocks.mockSingle,
      update: mocks.mockUpdate,
    };
    mocks.mockFrom.mockReturnValue(chain);
    mocks.mockSelect.mockReturnValue(chain);
    mocks.mockUpdate.mockReturnValue(chain);
    mocks.mockHeaders.mockResolvedValue({
      get: (name: string) => (name === 'x-real-ip' ? '203.0.113.9' : null),
    });
    mocks.mockRateLimit.mockReturnValue({ allowed: true, remaining: 29 });
  });

  describe('getAppSettings', () => {
    it('should return settings from DB', async () => {
      const mockData = { id: 'global', max_delivery_radius: 15, delivery_enabled: true };
      mocks.mockSelect.mockReturnValue({ eq: () => ({ single: () => Promise.resolve({ data: mockData, error: null }) }) });

      const result = await getAppSettings();
      expect(result.success).toBe(true);
      expect(result.data.max_delivery_radius).toBe(15);
    });

    it('should return error if table does not exist', async () => {
      mocks.mockSelect.mockReturnValue({ eq: () => ({ single: () => Promise.resolve({ data: null, error: { message: 'relation does not exist' } }) }) });

      const result = await getAppSettings();
      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('BUG-002: rate-limits anonymous calls per trusted IP before touching the DB', async () => {
      mocks.mockSelect.mockReturnValue({ eq: () => ({ single: () => Promise.resolve({ data: { id: 'global', max_delivery_radius: 15, delivery_enabled: true }, error: null }) }) });
      process.env.VERCEL = '1';
      try {
        const result = await getAppSettings();
        expect(mocks.mockRateLimit).toHaveBeenCalledWith('app_settings_203.0.113.9', expect.any(Number));
        expect(mocks.mockFrom).toHaveBeenCalledWith('app_settings');
        expect(result.success).toBe(true);
      } finally {
        delete process.env.VERCEL;
      }
    });

    it('BUG-002: rejects the (N+1)-th call inside the window (rate limit engages)', async () => {
      mocks.mockRateLimit.mockReturnValueOnce({ allowed: false, remaining: 0 });

      const result = await getAppSettings();
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/too many/i);
      expect(mocks.mockFrom).not.toHaveBeenCalled();
    });
  });

  describe('updateAppSettings', () => {
    it('should reject update without admin session', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: false, error: 'Unauthorized: admin session required' });
      const result = await updateAppSettings({ max_delivery_radius: 20 });
      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized: admin session required');
    });

    it('should update delivery radius with valid admin session', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      const result = await updateAppSettings({ max_delivery_radius: 20 });
      expect(result.success).toBe(true);
    });

    it('should toggle delivery enabled', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      const result = await updateAppSettings({ delivery_enabled: false });
      expect(result.success).toBe(true);
    });

    it('should return error on DB failure', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: null, error: { message: 'DB error' } }) });
      const result = await updateAppSettings({ max_delivery_radius: 20 });
      expect(result.success).toBe(false);
      expect(result.error).toBe('DB error');
    });

    it('should set updated_at timestamp', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      await updateAppSettings({ max_delivery_radius: 15 });
      const updateData = mocks.mockUpdate.mock.calls[0][0];
      expect(updateData.updated_at).toBeDefined();
    });

    it('rejects an out-of-range rating_display_threshold', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      const res = await updateAppSettings({ rating_display_threshold: 0 });
      expect(res.success).toBe(false);
    });

    it('saves the unified delivery rate pair together', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      const result = await updateAppSettings({
        delivery_flat_upto_2_km: 25,
        delivery_per_km_above_2: 15,
      });
      expect(result.success).toBe(true);
      expect(mocks.mockUpdate.mock.calls[0][0]).toMatchObject({
        delivery_flat_upto_2_km: 25,
        delivery_per_km_above_2: 15,
      });
    });

    it('rejects a partial unified rate update', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      const result = await updateAppSettings({ delivery_flat_upto_2_km: 25 });
      expect(result.success).toBe(false);
      expect(result.error).toBe('Both delivery rate fields are required together.');
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('rejects 2 * rate < flat before any DB write', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      const result = await updateAppSettings({
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 9,
      });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/at least ₹10\/km/i);
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('accepts the 2 * rate === flat boundary for the customer delivery charge pair', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      const result = await updateAppSettings({
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 10,
      });
      expect(result.success, result.error).toBe(true);
      expect(mocks.mockUpdate.mock.calls[0][0]).toMatchObject({
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 10,
      });
    });

    it('saves return_pay_enabled and return_pay_per_km and revalidates cache tags and paths', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      const result = await updateAppSettings({
        return_pay_enabled: true,
        return_pay_per_km: 5,
      });
      expect(result.success).toBe(true);
      expect(mocks.mockUpdate.mock.calls[0][0]).toMatchObject({
        return_pay_enabled: true,
        return_pay_per_km: 5,
      });
      expect(revalidateTag).toHaveBeenCalledWith('delivery-fee', { expire: 0 });
      expect(revalidateTag).toHaveBeenCalledWith('settings', { expire: 0 });
      expect(revalidatePath).toHaveBeenCalledWith('/admin/settings');
    });

    it('rejects invalid return_pay_per_km before any DB write', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      for (const bad of [0, -3, 3.5, 1001, Number.NaN]) {
        const result = await updateAppSettings({
          return_pay_enabled: true,
          return_pay_per_km: bad,
        });
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/whole number between ₹1 and ₹1,000/i);
      }
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('rejects non-boolean return_pay_enabled before any DB write', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      const result = await updateAppSettings({
        return_pay_enabled: 'yes' as unknown as boolean,
      });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/return pay toggle/i);
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('saves valid peak pay settings and revalidates tags and paths', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      const result = await updateAppSettings({
        peak_pay_enabled: true,
        peak_pay_start: '19:00',
        peak_pay_end: '22:00',
        peak_pay_amount: 15,
      });
      expect(result.success).toBe(true);
      expect(mocks.mockUpdate.mock.calls[0][0]).toMatchObject({
        peak_pay_enabled: true,
        peak_pay_start: '19:00',
        peak_pay_end: '22:00',
        peak_pay_amount: 15,
      });
      expect(revalidateTag).toHaveBeenCalledWith('delivery-fee', { expire: 0 });
      expect(revalidateTag).toHaveBeenCalledWith('settings', { expire: 0 });
      expect(revalidatePath).toHaveBeenCalledWith('/admin/settings');
    });

    it('saves customer delivery charge and rider base pairs independently with return/peak fields', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      const result = await updateAppSettings({
        delivery_flat_upto_2_km: 30,
        delivery_per_km_above_2: 20,
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 4,
        peak_pay_enabled: true,
        peak_pay_start: '19:00',
        peak_pay_end: '22:00',
        peak_pay_amount: 15,
        max_delivery_radius: 12,
      });
      expect(result.success, result.error).toBe(true);
      expect(mocks.mockUpdate.mock.calls[0][0]).toMatchObject({
        delivery_flat_upto_2_km: 30,
        delivery_per_km_above_2: 20,
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 4,
        peak_pay_enabled: true,
        peak_pay_start: '19:00',
        peak_pay_end: '22:00',
        peak_pay_amount: 15,
        max_delivery_radius: 12,
      });
    });

    it('saves a rider-base-only update without touching the customer pair', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      const result = await updateAppSettings({
        rider_base_flat_upto_2_km: 28,
        rider_base_per_km_above_2: 16,
      });
      expect(result.success, result.error).toBe(true);
      const updateData = mocks.mockUpdate.mock.calls[0][0];
      expect(updateData).toMatchObject({
        rider_base_flat_upto_2_km: 28,
        rider_base_per_km_above_2: 16,
      });
      expect(updateData).not.toHaveProperty('delivery_flat_upto_2_km');
      expect(updateData).not.toHaveProperty('delivery_per_km_above_2');
    });

    it('saves a customer-only update without touching the rider base pair', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      const result = await updateAppSettings({
        delivery_flat_upto_2_km: 24,
        delivery_per_km_above_2: 13,
      });
      expect(result.success, result.error).toBe(true);
      const updateData = mocks.mockUpdate.mock.calls[0][0];
      expect(updateData).toMatchObject({
        delivery_flat_upto_2_km: 24,
        delivery_per_km_above_2: 13,
      });
      expect(updateData).not.toHaveProperty('rider_base_flat_upto_2_km');
      expect(updateData).not.toHaveProperty('rider_base_per_km_above_2');
    });

    it('rejects a rider base half-pair independently before any DB write', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      for (const partial of [
        { rider_base_flat_upto_2_km: 25 },
        { rider_base_per_km_above_2: 15 },
      ]) {
        const result = await updateAppSettings({
          delivery_flat_upto_2_km: 30,
          delivery_per_km_above_2: 20,
          ...partial,
        });
        expect(result.success).toBe(false);
        expect(result.error).toBe('Both rider base pay rate fields are required together.');
      }
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
      expect(revalidateTag).not.toHaveBeenCalled();
      expect(revalidatePath).not.toHaveBeenCalled();
    });

    it('rejects invalid rider base values with valid customer pair before any DB write', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      const invalidPairs = [
        { rider_base_flat_upto_2_km: 20, rider_base_per_km_above_2: 9 },
        { rider_base_flat_upto_2_km: 0, rider_base_per_km_above_2: 15 },
        { rider_base_flat_upto_2_km: 25, rider_base_per_km_above_2: 1001 },
        { rider_base_flat_upto_2_km: 25.5, rider_base_per_km_above_2: 15 },
      ];
      for (const riderPair of invalidPairs) {
        const result = await updateAppSettings({
          delivery_flat_upto_2_km: 30,
          delivery_per_km_above_2: 20,
          ...riderPair,
        });
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/rider base pay/i);
      }
      const dropError = await updateAppSettings({
        delivery_flat_upto_2_km: 30,
        delivery_per_km_above_2: 20,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 9,
      });
      expect(dropError.error).toMatch(/at least ₹10\/km/i);
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
      expect(revalidateTag).not.toHaveBeenCalled();
      expect(revalidatePath).not.toHaveBeenCalled();
    });

    it('rejects invalid customer values with valid rider pair independently before any DB write', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      const invalidPairs = [
        { delivery_flat_upto_2_km: 20, delivery_per_km_above_2: 9 },
        { delivery_flat_upto_2_km: 0, delivery_per_km_above_2: 12 },
        { delivery_flat_upto_2_km: 20, delivery_per_km_above_2: 1001 },
        { delivery_flat_upto_2_km: 20.5, delivery_per_km_above_2: 12 },
      ];
      for (const customerPair of invalidPairs) {
        const result = await updateAppSettings({
          ...customerPair,
          rider_base_flat_upto_2_km: 25,
          rider_base_per_km_above_2: 15,
        });
        expect(result.success).toBe(false);
        expect(result.error).toBeTruthy();
        expect(result.error).not.toMatch(/rider base pay/i);
      }
      const halfPair = await updateAppSettings({
        delivery_flat_upto_2_km: 30,
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
      });
      expect(halfPair.success).toBe(false);
      expect(halfPair.error).toBe('Both delivery rate fields are required together.');
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
      expect(revalidateTag).not.toHaveBeenCalled();
      expect(revalidatePath).not.toHaveBeenCalled();
    });

    it('revalidates delivery-fee and settings cache tags immediately after saving both pairs', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
      const result = await updateAppSettings({
        delivery_flat_upto_2_km: 30,
        delivery_per_km_above_2: 20,
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
      });
      expect(result.success, result.error).toBe(true);
      expect(revalidateTag).toHaveBeenCalledWith('delivery-fee', { expire: 0 });
      expect(revalidateTag).toHaveBeenCalledWith('settings', { expire: 0 });
      expect(revalidatePath).toHaveBeenCalledWith('/admin/settings');
    });

    it('rejects invalid peak pay windows and amounts before any DB write', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      const invalidPayloads = [
        { peak_pay_enabled: true, peak_pay_start: null, peak_pay_end: '22:00', peak_pay_amount: 15 },
        { peak_pay_enabled: true, peak_pay_start: '19:00', peak_pay_end: null, peak_pay_amount: 15 },
        { peak_pay_enabled: true, peak_pay_start: null, peak_pay_end: null, peak_pay_amount: 15 },
        { peak_pay_enabled: true, peak_pay_start: '22:00', peak_pay_end: '19:00', peak_pay_amount: 15 },
        { peak_pay_enabled: true, peak_pay_start: '19:00', peak_pay_end: '19:00', peak_pay_amount: 15 },
        { peak_pay_enabled: true, peak_pay_start: '19:00', peak_pay_end: '24:00', peak_pay_amount: 15 },
        { peak_pay_enabled: true, peak_pay_start: '19:00', peak_pay_end: '22:00', peak_pay_amount: 0 },
        { peak_pay_enabled: true, peak_pay_start: '19:00', peak_pay_end: '22:00', peak_pay_amount: 1001 },
        { peak_pay_enabled: true, peak_pay_start: '19:00', peak_pay_end: '22:00', peak_pay_amount: 12.5 },
        { peak_pay_enabled: 'yes' as unknown as boolean },
      ];
      for (const payload of invalidPayloads) {
        const result = await updateAppSettings(payload);
        expect(result.success).toBe(false);
        expect(result.error).toBeTruthy();
      }
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('saves batching_enabled false and true on the global row with updated_at and revalidates', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      for (const value of [false, true]) {
        vi.clearAllMocks();
        vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
        mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [{ id: 'global' }], error: null }) });
        const result = await updateAppSettings({ batching_enabled: value });
        expect(result.success, result.error).toBe(true);
        expect(mocks.mockUpdate.mock.calls[0][0]).toMatchObject({ batching_enabled: value });
        expect(mocks.mockUpdate.mock.calls[0][0].updated_at).toBeDefined();
        expect(mocks.mockEq).toHaveBeenCalledWith('id', 'global');
        expect(revalidateTag).toHaveBeenCalledWith('settings', { expire: 0 });
        expect(revalidatePath).toHaveBeenCalledWith('/admin/settings');
        expect(revalidatePath).toHaveBeenCalledWith('/admin/orders');
      }
    });

    it('rejects non-boolean batching_enabled values before any DB write', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      for (const bad of ['false', 0, null, [], {}]) {
        const result = await updateAppSettings({
          batching_enabled: bad as unknown as boolean,
        });
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/automatic batching/i);
      }
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('reports a save failure when the global settings row was not updated', async () => {
      vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
      mocks.mockEq.mockReturnValue({ select: () => Promise.resolve({ data: [], error: null }) });
      const result = await updateAppSettings({ batching_enabled: false });
      expect(result.success).toBe(false);
      expect(result.error).toMatch(/global settings row/i);
      expect(revalidateTag).not.toHaveBeenCalled();
      expect(revalidatePath).not.toHaveBeenCalled();
    });
  });
});

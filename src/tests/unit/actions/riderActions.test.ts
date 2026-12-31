import { describe, it, expect, vi, beforeEach } from 'vitest';

// Hoisted mock functions
const mocks = vi.hoisted(() => ({
  mockSelect: vi.fn(),
  mockSingle: vi.fn(),
  mockMaybeSingle: vi.fn(),
  mockEq: vi.fn(),
  mockIs: vi.fn(),
  mockIn: vi.fn(),
  mockNot: vi.fn(),
  mockGte: vi.fn(),
  mockLte: vi.fn(),
  mockOrder: vi.fn(),
  mockLimit: vi.fn(),
  mockInsert: vi.fn(),
  mockUpdate: vi.fn(),
  mockUpsert: vi.fn(),
  mockDelete: vi.fn(),
  mockLt: vi.fn(),
  mockFrom: vi.fn(),
  mockRpc: vi.fn(),
  mockVerifyAdminSession: vi.fn(),
  mockVerifyRiderToken: vi.fn(),
}));

const distanceMocks = vi.hoisted(() => ({
  getGoogleMapsRouteData: vi.fn(),
  getGoogleMapsTripRouteData: vi.fn(),
  getGoogleMapsRouteMatrixData: vi.fn(),
  fetchRoutePolyline: vi.fn(),
}));

const writeMocks = vi.hoisted(() => ({ recordRiderLocation: vi.fn() }));

const batchingMocks = vi.hoisted(() => ({ isAutomaticBatchingEnabled: vi.fn() }));

vi.mock('@/lib/batchingConfig', () => ({
  isAutomaticBatchingEnabled: batchingMocks.isAutomaticBatchingEnabled,
  batchingEnabledFromRow: (row: { batching_enabled?: unknown } | null) =>
    typeof row?.batching_enabled === 'boolean' ? row.batching_enabled : true,
}));

vi.mock('@/lib/riderLocationWrite', () => ({
  recordRiderLocation: writeMocks.recordRiderLocation,
}));

const routeMocks = vi.hoisted(() => ({ ensureOrderRoutePolyline: vi.fn().mockResolvedValue(null) }));

vi.mock('@/lib/orderRoute', () => ({
  ensureOrderRoutePolyline: routeMocks.ensureOrderRoutePolyline,
}));

const revalidateMocks = vi.hoisted(() => ({
  revalidatePath: vi.fn(),
}));

const validationMocks = vi.hoisted(() => ({
  getRestoCoordinates: vi.fn().mockReturnValue({ lat: 24.79, lng: 85.01 }),
  isValidUUID: (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
  isValidLatLng: (lat: unknown, lng: unknown) =>
    typeof lat === 'number' &&
    Number.isFinite(lat) &&
    typeof lng === 'number' &&
    Number.isFinite(lng) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lng) <= 180,
}));

const cookiesMocks = vi.hoisted(() => ({
  set: vi.fn(),
  get: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: () => cookiesMocks,
  headers: vi.fn(async () => ({ get: () => '127.0.0.1' })),
}));

const authMocks = vi.hoisted(() => ({
  signRiderSession: vi.fn().mockResolvedValue('signed_token_123'),
  verifyRiderSession: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: mocks.mockVerifyAdminSession,
  verifyRiderToken: mocks.mockVerifyRiderToken,
  verifyRiderSession: authMocks.verifyRiderSession,
  signRiderSession: authMocks.signRiderSession,
}));

vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: vi.fn().mockResolvedValue({
    flatUpTo2Km: 20,
    perKmAbove2: 12,
  }),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    from: mocks.mockFrom,
    rpc: mocks.mockRpc,
  },
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: distanceMocks.getGoogleMapsRouteData,
  getGoogleMapsTripRouteData: distanceMocks.getGoogleMapsTripRouteData,
  getGoogleMapsRouteMatrixData: distanceMocks.getGoogleMapsRouteMatrixData,
}));

vi.mock('@/lib/routePolyline', () => ({
  fetchRoutePolyline: distanceMocks.fetchRoutePolyline,
}));

vi.mock('@/lib/validation', () => ({
  getRestoCoordinates: validationMocks.getRestoCoordinates,
  isValidUUID: validationMocks.isValidUUID,
  isValidLatLng: validationMocks.isValidLatLng,
}));

vi.mock('next/cache', () => ({
  revalidatePath: revalidateMocks.revalidatePath,
}));

vi.mock('@/lib/rateLimit', () => ({
  rateLimit: vi.fn(() => ({ allowed: true, remaining: 9 })),
}));

vi.mock('bcryptjs', () => ({
  default: {
    compare: vi.fn(),
  },
}));


import {
  loginRider,
  logoutRider,
  getRiderSession,
  acceptOrder,
  startRiding,
  markOrderAsDeliveredRider,
  setRiderOnline,
  updateLocation,
  getRiderStats,
  getRiderActiveOrder,
  getRiderActiveOrders,
  getRiderPendingReturns,
  getUnassignedOrders,
  getOffersForRider,
  acceptSecondOrderOffer,
  rejectOffer,
  OFFER_REJECT_COOLDOWN_SECONDS,
  getRider24HHistory,
  getRiderEarningHistory,
} from '@/app/actions/riderActions';

import { calculateRiderPayout } from '@/lib/riderPayout';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { estimateRoadRoute } from '@/lib/batch';

import bcrypt from 'bcryptjs';

interface AcceptOrderSuccess {
  success: boolean;
  distanceKm?: number | null;
  durationSeconds?: number | null;
  earning?: number;
  error?: string;
}

describe('riderActions', () => {
  const VALID_RIDER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const VALID_ORDER_ID = '11111111-2222-3333-4444-555555555555';

  beforeEach(() => {
    // Reset all mock functions to clear queued return values and call history
    mocks.mockSelect.mockReset();
    mocks.mockSingle.mockReset();
    mocks.mockMaybeSingle.mockReset();
    mocks.mockEq.mockReset();
    mocks.mockIs.mockReset();
    mocks.mockIn.mockReset();
    mocks.mockNot.mockReset();
    mocks.mockGte.mockReset();
    mocks.mockLte.mockReset();
    mocks.mockOrder.mockReset();
    mocks.mockLimit.mockReset();
    mocks.mockInsert.mockReset();
    mocks.mockUpdate.mockReset();
    mocks.mockUpsert.mockReset();
    mocks.mockDelete.mockReset();
    mocks.mockLt.mockReset();
    mocks.mockFrom.mockReset();
    mocks.mockRpc.mockReset();
    mocks.mockVerifyAdminSession.mockReset();
    mocks.mockVerifyRiderToken.mockReset();
    distanceMocks.getGoogleMapsRouteData.mockReset();
    distanceMocks.getGoogleMapsTripRouteData.mockReset();
    distanceMocks.getGoogleMapsRouteMatrixData.mockReset();
    distanceMocks.getGoogleMapsRouteMatrixData.mockResolvedValue(null);
    distanceMocks.fetchRoutePolyline.mockReset();
    distanceMocks.fetchRoutePolyline.mockResolvedValue(null);
    routeMocks.ensureOrderRoutePolyline.mockReset();
    routeMocks.ensureOrderRoutePolyline.mockResolvedValue(null);
    clearTripRouteCaches();
    clearBatchMatrixCaches();
    revalidateMocks.revalidatePath.mockReset();
    cookiesMocks.set.mockReset();
    cookiesMocks.get.mockReset();
    authMocks.signRiderSession.mockReset();
    authMocks.signRiderSession.mockResolvedValue('signed_token_123');
    authMocks.verifyRiderSession.mockReset();
    writeMocks.recordRiderLocation.mockReset();
    writeMocks.recordRiderLocation.mockResolvedValue({ success: true });
    batchingMocks.isAutomaticBatchingEnabled.mockReset();
    batchingMocks.isAutomaticBatchingEnabled.mockResolvedValue(true);

    // Default: admin session valid
    mocks.mockVerifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });

    // Default: rider token valid
    mocks.mockVerifyRiderToken.mockResolvedValue({
      success: true,
      session: { id: VALID_RIDER_ID, name: 'Test Rider', phone: '9999999999' },
    });

    // Mock bcrypt compare by default
    vi.spyOn(bcrypt, 'compare').mockResolvedValue(true as never);

    // Default chain that resolves most queries
    const chain = {
      select: mocks.mockSelect,
      insert: mocks.mockInsert,
      update: mocks.mockUpdate,
      upsert: mocks.mockUpsert,
      delete: mocks.mockDelete,
      eq: mocks.mockEq,
      is: mocks.mockIs,
      in: mocks.mockIn,
      not: mocks.mockNot,
      gte: mocks.mockGte,
      lte: mocks.mockLte,
      lt: mocks.mockLt,
      order: mocks.mockOrder,
      limit: mocks.mockLimit,
      single: mocks.mockSingle,
      maybeSingle: mocks.mockMaybeSingle,
    };

    mocks.mockFrom.mockReturnValue(chain);
    mocks.mockSelect.mockReturnValue(chain);
    mocks.mockInsert.mockReturnValue(chain);
    mocks.mockUpdate.mockReturnValue(chain);
    mocks.mockUpsert.mockReturnValue(chain);
    mocks.mockDelete.mockReturnValue(chain);
    mocks.mockEq.mockReturnValue(chain);
    mocks.mockIs.mockReturnValue(chain);
    mocks.mockIn.mockReturnValue(chain);
    mocks.mockNot.mockReturnValue(chain);
    mocks.mockGte.mockReturnValue(chain);
    mocks.mockLte.mockReturnValue(chain);
    mocks.mockLt.mockReturnValue(chain);
    mocks.mockOrder.mockReturnValue(chain);
    mocks.mockLimit.mockReturnValue(chain);
    // Default single: resolve with a valid rider row for rider reads
    mocks.mockSingle.mockResolvedValue({ data: { id: VALID_RIDER_ID }, error: null });
    mocks.mockMaybeSingle.mockResolvedValue({ data: null, error: null });
    mocks.mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'consume_auth_attempt') {
        return { data: { allowed: true, remaining: 5, retry_after_seconds: 0 }, error: null };
      }
      return { error: null };
    });
  });

  // VC-5.2: delivery now requires the rider's last known position at the drop.
  const mockRiderLocationQuery = {
    select: () => ({
      eq: () => ({
        single: () => Promise.resolve({
          data: {
            current_location: { lat: 24.79, lng: 85.01 },
            location_updated_at: new Date().toISOString(),
          },
          error: null,
        }),
      }),
    }),
  };

  const firstStopQuery = (rows: unknown, error: unknown = null) => ({
    select: () => ({
      eq: () => ({
        eq: () => ({
          limit: () => Promise.resolve({ data: rows, error }),
        }),
      }),
    }),
  });

  const STALE_LOCATION_AGE_MS = 2 * 60 * 60 * 1000;

  const mockStaleRiderLocationQuery = {
    select: () => ({
      eq: () => ({
        single: () => Promise.resolve({
          data: {
            current_location: { lat: 24.79, lng: 85.01 },
            location_updated_at: new Date(Date.now() - STALE_LOCATION_AGE_MS).toISOString(),
          },
          error: null,
        }),
      }),
    }),
  };

  function mockCandidateQuery(data: unknown) {
    const chain: { is: () => typeof chain; in: () => { order: () => Promise<{ data: unknown; error: null }> } } = {
      is: () => chain,
      in: () => ({ order: () => Promise.resolve({ data, error: null }) }),
    };
    return { select: () => chain };
  }

  // ─── loginRider ───────────────────────────────────────────────────
  describe('loginRider', () => {
    it('should return rider data on valid credentials', async () => {
      const mockRider = { id: VALID_RIDER_ID, phone: '9999999999', name: 'Test Rider', password_hash: 'hashed_pw_123' };
      mocks.mockSingle.mockResolvedValueOnce({ data: mockRider, error: null });

      const result = await loginRider('9999999999', 'hashed_pw_123');

      expect(result.success).toBe(true);
      const { password_hash, ...expectedRider } = mockRider;
      expect(result.rider).toEqual(expectedRider);
      expect(result.token).toBe('signed_token_123');
      expect(mocks.mockFrom).toHaveBeenCalledWith('riders');
      expect(authMocks.signRiderSession).toHaveBeenCalledWith({
        id: VALID_RIDER_ID,
        name: 'Test Rider',
        phone: '9999999999',
      }, 0);
    });

    it('should return error on invalid credentials', async () => {
      mocks.mockSingle.mockResolvedValueOnce({ data: null, error: { message: 'not found' } });

      const result = await loginRider('9999999999', 'wrong_pw');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid phone or password');
    });

    it('should return error when rider is deactivated', async () => {
      const mockRider = { id: VALID_RIDER_ID, phone: '9999999999', name: 'Test Rider', password_hash: 'some_hash', is_active: false };
      mocks.mockSingle.mockResolvedValueOnce({ data: mockRider, error: null });

      const result = await loginRider('9999999999', 'test123');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Rider account is deactivated');
    });

    it('should handle unexpected bcrypt errors gracefully', async () => {
      const mockRider = { id: VALID_RIDER_ID, phone: '9999999999', name: 'Test Rider', password_hash: 'some_hash' };
      mocks.mockSingle.mockResolvedValueOnce({ data: mockRider, error: null });
      vi.spyOn(bcrypt, 'compare').mockRejectedValueOnce(new Error('bcrypt internal error') as never);

      const result = await loginRider('9999999999', 'test123');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid phone or password');
    });

    it('should handle unexpected supabase query rejection gracefully', async () => {
      mocks.mockSingle.mockRejectedValueOnce(new Error('connection failed'));

      const result = await loginRider('9999999999', 'test123');

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('should return error when rider has no password_hash field', async () => {
      const mockRider = { id: VALID_RIDER_ID, phone: '9999999999', name: 'Test Rider' };
      mocks.mockSingle.mockResolvedValueOnce({ data: mockRider, error: null });

      const result = await loginRider('9999999999', 'test123');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid phone or password');
    });

    it('should accept plaintext password and compare against stored hash via bcrypt', async () => {
      const mockRider = { id: VALID_RIDER_ID, phone: '9999999999', name: 'Test Rider', password_hash: '$2b$10$hashed' };
      mocks.mockSingle.mockResolvedValueOnce({ data: mockRider, error: null });
      vi.spyOn(bcrypt, 'compare').mockResolvedValueOnce(true as never);

      const result = await loginRider('9999999999', 'plaintext_password');

      expect(result.success).toBe(true);
      expect(bcrypt.compare).toHaveBeenCalledWith('plaintext_password', '$2b$10$hashed');
    });

    it('BUG-011: embeds the rider token_version epoch in the signed JWT', async () => {
      const mockRider = { id: VALID_RIDER_ID, phone: '9999999999', name: 'Test Rider', password_hash: 'hashed_pw_123', token_version: 42 };
      mocks.mockSingle.mockResolvedValueOnce({ data: mockRider, error: null });

      const result = await loginRider('9999999999', 'hashed_pw_123');

      expect(result.success).toBe(true);
      expect(authMocks.signRiderSession).toHaveBeenCalledWith(
        { id: VALID_RIDER_ID, name: 'Test Rider', phone: '9999999999' },
        42
      );
    });
  });

  // ─── logoutRider (BUG-011: server-side invalidation) ──────────────
  describe('logoutRider', () => {
    it('BUG-011: bumps the rider token_version so outstanding JWTs die', async () => {
      mocks.mockUpdate.mockReturnValueOnce({
        eq: () => Promise.resolve({ error: null }),
      });

      const result = await logoutRider(VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(mocks.mockUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ token_version: expect.any(Number), is_online: false })
      );
    });

    it('BUG-011: still returns success but skips the bump for invalid rider IDs', async () => {
      const result = await logoutRider('not-a-uuid');
      expect(result.success).toBe(false);
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('BUG-011: clears the httpOnly rider_session cookie on logout', async () => {
      mocks.mockUpdate.mockReturnValueOnce({
        eq: () => Promise.resolve({ error: null }),
      });

      const result = await logoutRider(VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(cookiesMocks.set).toHaveBeenCalledWith('rider_session', '', expect.objectContaining({ httpOnly: true, maxAge: 0 }));
    });
  });

  // ─── BUG-011 (c): httpOnly cookie session, never localStorage ─────
  describe('BUG-011 rider cookie session', () => {
    it('loginRider sets the httpOnly rider_session cookie with the signed JWT', async () => {
      const mockRider = { id: VALID_RIDER_ID, phone: '9999999999', name: 'Test Rider', password_hash: 'hashed_pw_123' };
      mocks.mockSingle.mockResolvedValueOnce({ data: mockRider, error: null });

      await loginRider('9999999999', 'hashed_pw_123');

      expect(cookiesMocks.set).toHaveBeenCalledWith(
        'rider_session',
        'signed_token_123',
        expect.objectContaining({ httpOnly: true, sameSite: 'lax', path: '/' })
      );
    });

    it('loginRider failure does not set a cookie', async () => {
      mocks.mockSingle.mockResolvedValueOnce({ data: null, error: { message: 'not found' } });

      await loginRider('9999999999', 'wrong_pw');

      expect(cookiesMocks.set).not.toHaveBeenCalled();
    });

    it('getRiderSession returns rider + token from a valid httpOnly cookie', async () => {
      cookiesMocks.get.mockReturnValueOnce({ value: 'signed_token_123' });
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({
        success: true,
        session: { id: VALID_RIDER_ID, name: 'Test Rider', phone: '9999999999' },
      });

      const result = await getRiderSession();

      expect(result.success).toBe(true);
      expect(result.rider).toEqual({
        id: VALID_RIDER_ID,
        name: 'Test Rider',
        phone: '9999999999',
        is_online: false,
      });
      expect(result.token).toBe('signed_token_123');
      // Exactly one auth verification: the cookie is verified once, not re-verified.
      expect(mocks.mockVerifyRiderToken).toHaveBeenCalledTimes(1);
      expect(mocks.mockVerifyRiderToken).toHaveBeenCalledWith('signed_token_123');
    });

    it('getRiderSession returns is_online: true when presence row is online', async () => {
      cookiesMocks.get.mockReturnValueOnce({ value: 'signed_token_123' });
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({
        success: true,
        session: { id: VALID_RIDER_ID, name: 'Test Rider', phone: '9999999999' },
      });
      mocks.mockMaybeSingle.mockResolvedValueOnce({ data: { is_online: true }, error: null });

      const result = await getRiderSession();

      expect(result.success).toBe(true);
      expect(result.rider).toEqual({
        id: VALID_RIDER_ID,
        name: 'Test Rider',
        phone: '9999999999',
        is_online: true,
      });
      expect(result.token).toBe('signed_token_123');
    });

    it('getRiderSession fails when there is no valid cookie session', async () => {
      cookiesMocks.get.mockReturnValueOnce(undefined);
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

      const result = await getRiderSession();

      expect(result.success).toBe(false);
      expect(result.rider).toBeUndefined();
      expect(result.token).toBeUndefined();
      expect(mocks.mockVerifyRiderToken).toHaveBeenCalledTimes(1);
      expect(mocks.mockVerifyRiderToken).toHaveBeenCalledWith('');
    });

    it('getRiderSession fails when the cookie token fails epoch/is_active verification', async () => {
      cookiesMocks.get.mockReturnValueOnce({ value: 'signed_token_123' });
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

      const result = await getRiderSession();

      expect(result.success).toBe(false);
      expect(mocks.mockVerifyRiderToken).toHaveBeenCalledTimes(1);
    });
  });

  // ─── acceptOrder ──────────────────────────────────────────────────
  describe('acceptOrder', () => {
    it('should reject when rider session is invalid', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized');
    });

    it('BUG-013: surfaces the DB cap trigger raise when the JS count raced past', async () => {
      const mockOrder = { distance_km: 2, duration_seconds: null, lat: null, lng: null, rider_earning: 40 };
      const mockRider = { phone: '8888888888' };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) }) // early check: rider_id is null
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }) // order details
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: null, error: null }) }) }) }) }) // JS count raced: saw < 2
        .mockReturnValueOnce({ // FCFS update rejected by trg_enforce_rider_active_cap
          update: () => ({
            eq: () => ({
              is: () => ({
                is: () => ({
                  is: () => ({
                    in: () => ({
                      select: () => Promise.resolve({ data: null, error: { message: `Rider ${VALID_RIDER_ID} already has 2 active orders` } }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toContain('already has 2 active orders');
    });

    it('surfaces the switch-off one-active DB cap raise when the JS count raced past', async () => {
      const mockOrder = { distance_km: 2, duration_seconds: null, lat: null, lng: null, rider_earning: 40 };
      const mockRider = { phone: '8888888888' };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: null, error: null }) }) }) }) })
        .mockReturnValueOnce({
          update: () => ({
            eq: () => ({
              is: () => ({
                is: () => ({
                  is: () => ({
                    in: () => ({
                      select: () => Promise.resolve({ data: null, error: { message: `Rider ${VALID_RIDER_ID} already has 1 active order (automatic batching is off)` } }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toContain('already has 1 active order');
    });

    it('should reject when the session token is empty', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

      const result = await acceptOrder('', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized');
    });

    it('should reject when rider session ID does not match riderId param', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({
        success: true,
        session: { id: 'different-rider-id', name: 'Other', phone: '1111111111' },
      });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized: rider session does not match');
    });

    it('should reject invalid UUID for orderId', async () => {
      const result = await acceptOrder('valid_token', 'not-a-uuid', VALID_RIDER_ID);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid order or rider ID');
    });

    it('should reject invalid UUID for riderId', async () => {
      const result = await acceptOrder('valid_token', VALID_ORDER_ID, 'bad-id');
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid order or rider ID');
    });

    it('rejects accepting an order suppressed by pickup_issue_at until the owner reconfirms readiness', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: {
                rider_id: null,
                rapido_booked_at: null,
                pickup_issue_at: '2026-12-28T10:00:00.000Z',
              },
              error: null,
            }),
          }),
        }),
      });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      if (!result.success) expect(result.error).toMatch(/pickup issue|readiness/i);
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('should accept order with existing distance_km and compute earning', async () => {
      const mockOrder = { distance_km: 5.2, duration_seconds: 600, lat: 24.79, lng: 85.01 };
      const mockRider = { phone: '8888888888' };
      const mockUpdatedRows = [{ id: VALID_ORDER_ID }];

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }) // order details
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: null, error: null }) }) }) }) }) // active orders check
        .mockReturnValueOnce({ // FCFS update
          update: () => ({
            eq: () => ({
              is: () => ({
                is: () => ({
                  is: () => ({
                    in: () => ({
                      select: () => Promise.resolve({ data: mockUpdatedRows, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect((result as unknown as AcceptOrderSuccess).distanceKm).toBe(5.2);
      // unified payout for 5.2 km: Math.round(12 × 5.2) = 62
      expect((result as unknown as AcceptOrderSuccess).earning).toBe(62);
    });

    it('stamps rider_accepted_at from the DB clock for consistent trip-start suppression', async () => {
      mocks.mockRpc.mockImplementation(async (fn: string) => {
        if (fn === 'db_now') return { data: '2030-01-02T03:04:05.000Z', error: null };
        return { error: null };
      });
      const mockOrder = { distance_km: 5.2, duration_seconds: 600, lat: 24.79, lng: 85.01 };
      const mockRider = { phone: '8888888888' };
      const updateMock = vi.fn(() => ({
        eq: () => ({
          is: () => ({
            is: () => ({
              is: () => ({
                in: () => ({
                  select: () => Promise.resolve({ data: [{ id: VALID_ORDER_ID }], error: null }),
                }),
              }),
            }),
          }),
        }),
      }));

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: null, error: null }) }) }) }) })
        .mockReturnValueOnce({ update: updateMock });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({ rider_accepted_at: '2030-01-02T03:04:05.000Z' }),
      );
    });

    it('uses the non-default rider payout config when computing accept earning, never the customer delivery fee', async () => {
      vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce({
        flatUpTo2Km: 30,
        perKmAbove2: 20,
      });
      const mockOrder = {
        distance_km: 5.2,
        duration_seconds: 600,
        lat: 24.79,
        lng: 85.01,
        delivery_fee: 0,
      };
      const mockRider = { phone: '8888888888' };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: null, error: null }) }) }) }) })
        .mockReturnValueOnce({
          update: () => ({
            eq: () => ({
              is: () => ({
                is: () => ({
                  is: () => ({
                    in: () => ({
                      select: () => Promise.resolve({ data: [{ id: VALID_ORDER_ID }], error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      // Rider config 30/20: round(5.2 * 20) = 104 (default 20/12 would pay 62).
      expect((result as unknown as AcceptOrderSuccess).earning).toBe(104);
    });

    it('re-accepting a released parcel computes solo base, return, and frozen peak breakdown', async () => {
      vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce({
        flatUpTo2Km: 20,
        perKmAbove2: 12,
        returnPayEnabled: true,
        returnPayPerKm: 3,
        peakPayEnabled: false,
        peakPayStart: null,
        peakPayEnd: null,
        peakPayAmount: 0,
      });
      const mockOrder = {
        distance_km: 5,
        duration_seconds: 900,
        lat: 24.79,
        lng: 85.01,
        created_at: new Date().toISOString(),
        rider_earning: null,
        rider_peak_pay: 15,
      };
      let capturedUpdate: Record<string, unknown> | null = null;

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { phone: '8888888888', is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce({
          update: (payload: Record<string, unknown>) => {
            capturedUpdate = payload;
            return {
              eq: () => ({ is: () => ({ is: () => ({ is: () => ({ in: () => ({ select: () => Promise.resolve({ data: [{ id: VALID_ORDER_ID }], error: null }) }) }) }) }) }),
            };
          },
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      // base 5 * 12 = 60, return 5 * 3 = 15, frozen peak 15 => 90 (not stale batched 75).
      expect((result as unknown as AcceptOrderSuccess).earning).toBe(90);
      expect(capturedUpdate).toEqual(
        expect.objectContaining({
          rider_earning: 90,
          rider_base_pay: 60,
          rider_return_pay: 15,
        }),
      );
      expect(capturedUpdate).not.toHaveProperty('rider_peak_pay');
    });

    it('should use estimateRoadRoute when distance_km is missing (zero Google calls)', async () => {
      const mockOrder = { distance_km: null, duration_seconds: null, lat: 24.79, lng: 85.01, prep_deadline: null, created_at: new Date().toISOString(), rider_earning: null };
      const mockRider = { phone: '8888888888', is_online: true };
      const mockUpdatedRows = [{ id: VALID_ORDER_ID }];

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null, rapido_booked_at: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }) // order details
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) }) // active orders check
        .mockReturnValueOnce({ // FCFS update
          update: () => ({
            eq: () => ({
              is: () => ({
                is: () => ({
                  is: () => ({
                    in: () => ({
                      select: () => Promise.resolve({ data: mockUpdatedRows, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(distanceMocks.getGoogleMapsRouteData).not.toHaveBeenCalled();
      expect(distanceMocks.getGoogleMapsTripRouteData).not.toHaveBeenCalled();
      // estimateRoadRoute from resto (24.79,85.01) to order (24.79,85.01) is ~0 (proximity override not in estimate, but haversine 0)
      const est = estimateRoadRoute({ lat: 24.79, lng: 85.01 }, { lat: 24.79, lng: 85.01 });
      expect((result as unknown as AcceptOrderSuccess).distanceKm).toBeCloseTo(est.distanceKm, 2);
      expect((result as unknown as AcceptOrderSuccess).durationSeconds).toBeCloseTo(est.durationSeconds, 0);
      expect((result as unknown as AcceptOrderSuccess).earning).toBe(calculateRiderPayout(est.distanceKm));
      // second accept within TTL reuses same estimate without extra Google
      expect(distanceMocks.getGoogleMapsRouteData).not.toHaveBeenCalled();
    });

    it('P18: refuses an accept when distance cannot be derived and no prior earning exists', async () => {
      const mockOrder = { distance_km: null, duration_seconds: null, lat: null, lng: null, rider_earning: null };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null, rapido_booked_at: null }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/route unavailable/i);
      expect(mocks.mockFrom).toHaveBeenCalledTimes(2);
    });

    it('P18: preserves a stored earning when the route cannot be derived', async () => {
      const mockOrder = { distance_km: null, duration_seconds: null, lat: null, lng: null, rider_earning: 55 };
      let capturedUpdate: Record<string, unknown> | null = null;

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null, rapido_booked_at: null }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { phone: '8888888888', is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce({
          update: (payload: Record<string, unknown>) => {
            capturedUpdate = payload;
            return {
              eq: () => ({ is: () => ({ is: () => ({ is: () => ({ in: () => ({ select: () => Promise.resolve({ data: [{ id: VALID_ORDER_ID }], error: null }) }) }) }) }) }),
            };
          },
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect((result as unknown as AcceptOrderSuccess).earning).toBe(55);
      expect((capturedUpdate as unknown as { rider_earning: number }).rider_earning).toBe(55);
      expect((capturedUpdate as Record<string, unknown>)).not.toHaveProperty('distance_km');
    });

    it('BUG: estimate accept publishes INTEGER duration_seconds (DB column is integer)', async () => {
      const mockOrder = { distance_km: null, duration_seconds: null, lat: 24.795, lng: 85.015, prep_deadline: null, created_at: new Date().toISOString(), rider_earning: null };
      const mockRider = { phone: '8888888888', is_online: true };
      let updatePayload: Record<string, unknown> | null = null;

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null, rapido_booked_at: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }) // order details
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) }) // active orders check
        .mockReturnValueOnce({ // FCFS update — capture payload
          update: (payload: Record<string, unknown>) => {
            updatePayload = payload;
            return {
              eq: () => ({
                is: () => ({
                  is: () => ({
                    is: () => ({
                      in: () => ({
                        select: () => Promise.resolve({ data: [{ id: VALID_ORDER_ID }], error: null }),
                      }),
                    }),
                  }),
                }),
              }),
            };
          },
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(updatePayload).not.toBeNull();
      expect(Number.isInteger(updatePayload!.duration_seconds)).toBe(true);
    });

    it('should return error when order is already taken (zero rows updated)', async () => {
      const mockOrder = { distance_km: 2, duration_seconds: null, lat: null, lng: null, rider_earning: 40 };
      const mockRider = { phone: '8888888888' };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }) // order details
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: null, error: null }) }) }) }) }) // active orders check
        .mockReturnValueOnce({ // FCFS update returns empty
          update: () => ({
            eq: () => ({
              is: () => ({
                is: () => ({
                  is: () => ({
                    in: () => ({
                      select: () => Promise.resolve({ data: [], error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Order already taken or no longer available');
    });

    it('should reject immediately if order already has a rider_id (early race check)', async () => {
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: 'some-other-rider' }, error: null }) }) }) }); // early rider_id check shows taken

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Order already taken or no longer available');
    });

    it('should return error when FCFS update has DB error', async () => {
      const mockOrder = { distance_km: 2, duration_seconds: null, lat: null, lng: null, rider_earning: 40 };
      const mockRider = { phone: '8888888888' };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }) // order details
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: null, error: null }) }) }) }) }) // active orders check
        .mockReturnValueOnce({ // FCFS update with DB error
          update: () => ({
            eq: () => ({
              is: () => ({
                is: () => ({
                  is: () => ({
                    in: () => ({
                      select: () => Promise.resolve({ data: null, error: { message: 'DB failure' } }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('DB failure');
    });

    it('F22: does NOT null-out distance or earning when the order row fetch fails', async () => {
      const mockRider = { phone: '8888888888' };
      const updateMock = vi.fn(() => ({
        eq: () => ({
          is: () => ({
            is: () => ({
              is: () => ({
                in: () => ({
                  select: () => Promise.resolve({ data: [{ id: VALID_ORDER_ID }], error: null }),
                }),
              }),
            }),
          }),
        }),
      }));

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null, rapido_booked_at: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: null, error: { message: 'temporary' } }) }) }) }) // detail fetch fails
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone (must NOT be reached)
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: null, error: null }) }) }) }) }) // active orders check (must NOT be reached)
        .mockReturnValueOnce({ update: updateMock }); // FCFS update (must NOT be reached)

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(updateMock).not.toHaveBeenCalled();
    });

    it('F22: with lat/lng present and no stored earning, uses estimateRoadRoute (zero Google) and publishes computed earning', async () => {
      const mockRider = { phone: '9000000000', is_online: true };
      const updateMock = vi.fn(() => ({
        eq: () => ({
          is: () => ({
            is: () => ({
              is: () => ({
                in: () => ({
                  select: () => Promise.resolve({ data: [{ id: VALID_ORDER_ID }], error: null }),
                }),
              }),
            }),
          }),
        }),
      }));

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null, rapido_booked_at: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { distance_km: null, duration_seconds: null, lat: 24.8, lng: 85.0, prep_deadline: null, created_at: new Date().toISOString(), rider_earning: null }, error: null }) }) }) }) // order details: no stored route and no frozen earning; lat/lng present
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) }) // active orders check
        .mockReturnValueOnce({ update: updateMock }); // FCFS update

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(distanceMocks.getGoogleMapsRouteData).not.toHaveBeenCalled();
      const est = estimateRoadRoute({ lat: 24.79, lng: 85.01 }, { lat: 24.8, lng: 85.0 });
      const expectedEarning = calculateRiderPayout(est.distanceKm);
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({ rider_earning: expectedEarning, distance_km: expect.any(Number), duration_seconds: expect.any(Number) }),
      );
    });

    it('F22: preserves prior rider_earning when distance and coords are absent (no recompute)', async () => {
      const mockRider = { phone: '9000000000', is_online: true };
      const updateMock = vi.fn(() => ({
        eq: () => ({
          is: () => ({
            is: () => ({
              is: () => ({
                in: () => ({
                  select: () => Promise.resolve({ data: [{ id: VALID_ORDER_ID }], error: null }),
                }),
              }),
            }),
          }),
        }),
      }));

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null, rapido_booked_at: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { distance_km: null, duration_seconds: null, lat: null, lng: null, prep_deadline: null, created_at: new Date().toISOString(), rider_earning: 60 }, error: null }) }) }) }) // order details: no coords, no distance, prior earning 60
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) }) // active orders check
        .mockReturnValueOnce({ update: updateMock }); // FCFS update

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(updateMock).toHaveBeenCalledWith(
        expect.objectContaining({ rider_earning: 60 }),
      );
      expect(updateMock).toHaveBeenCalledWith(
        expect.not.objectContaining({ distance_km: expect.anything() }),
      );
    });

    it('should reject via FCFS guard when early check passes but order taken before update', async () => {
      const mockOrder = { distance_km: 2, duration_seconds: null, lat: null, lng: null, rider_earning: 40 };
      const mockRider = { phone: '8888888888' };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) }) // early check: rider_id is null
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }) // order details
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: null, error: null }) }) }) }) }) // active orders check
        .mockReturnValueOnce({ // FCFS update: returns empty (another rider claimed it first)
          update: () => ({
            eq: () => ({
              is: () => ({
                is: () => ({
                  is: () => ({
                    in: () => ({
                      select: () => Promise.resolve({ data: [], error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Order already taken or no longer available');
    });

    // Phase 0: solo-only FCFS — acceptOrder must never create a batch.
    it('should never write batch_id on accept (solo-only FCFS)', async () => {
      const mockOrder = { distance_km: 2.5, duration_seconds: 600, lat: null, lng: null };
      const mockRider = { phone: '8888888888' };
      const mockUpdatedRows = [{ id: VALID_ORDER_ID }];
      let capturedUpdate: Record<string, unknown> | null = null;

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }) // order details
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => Promise.resolve({ data: [], error: null }) }) }) }) // active orders: none
        .mockReturnValueOnce({ // FCFS update — capture payload
          update: (payload: Record<string, unknown>) => {
            capturedUpdate = payload;
            return {
              eq: () => ({
                is: () => ({
                  is: () => ({
                    is: () => ({
                      in: () => ({
                        select: () => Promise.resolve({ data: mockUpdatedRows, error: null }),
                      }),
                    }),
                  }),
                }),
              }),
            };
          },
        });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(capturedUpdate).not.toBeNull();
      expect(capturedUpdate as Record<string, unknown>).not.toHaveProperty('batch_id');
    });

    it('rejects a second active accept when rider already has 1 ready active order without updating', async () => {
      const mockOrder = { distance_km: 2.5, duration_seconds: 600, lat: 24.795, lng: 85.015 };
      const mockRider = { phone: '8888888888', is_online: true };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => Promise.resolve({ data: [{ id: 'other-order-id', lat: 24.793, lng: 85.013, distance_km: 2.0, order_status: 'ready' }], error: null }) }) }) });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Complete your active order first.');
      expect(mocks.mockFrom).toHaveBeenCalledTimes(4);
      expect(distanceMocks.getGoogleMapsTripRouteData).not.toHaveBeenCalled();
      expect(distanceMocks.getGoogleMapsRouteData).not.toHaveBeenCalled();
    });

    it('rejects a second active accept when the first order is out_for_delivery — solo fallback never batches', async () => {
      const mockOrder = { distance_km: 5.0, duration_seconds: 600, lat: 24.79, lng: 85.06 };
      const mockRider = { phone: '8888888888', is_online: true };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => Promise.resolve({ data: [{ id: 'active-1', lat: 24.793, lng: 85.02, distance_km: 3.0, order_status: 'out_for_delivery' }], error: null }) }) }) });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Complete your active order first.');
      expect(distanceMocks.getGoogleMapsTripRouteData).not.toHaveBeenCalled();
    });

    it('GAP-7 [C7.2]: should reject accept when order is stale past prep_deadline + grace with no DB write', async () => {
      const now = Date.now();
      const mockOrder = {
        distance_km: 2.5,
        duration_seconds: 600,
        lat: 24.79,
        lng: 85.05,
        prep_deadline: new Date(now - 30 * 60 * 1000).toISOString(),
      };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }); // order details returns stale order

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/stale/i);
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('GAP-7 [C7.3]: should reject accept when rider is_online is false with clear error and no DB write', async () => {
      const mockOrder = { distance_km: 2.5, duration_seconds: 600, lat: 24.79, lng: 85.05 };
      const mockRider = { phone: '8888888888', is_online: false };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null }, error: null }) }) }) }) // early rider_id check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }) // order details
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }); // rider details: is_online = false

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/offline/i);
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('should reject accept when order is booked for Rapido', async () => {
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null, rapido_booked_at: '2026-09-21T18:00:00Z' }, error: null }) }) }) });

      const result = await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/already taken or no longer available/i);
      expect(mocks.mockUpdate).not.toHaveBeenCalled();
    });

    it('acceptOrder final update atomically refuses Rapido-booked orders', async () => {
      const mockOrder = { distance_km: 5.2, duration_seconds: 600, lat: 24.79, lng: 85.01 };
      const mockRider = { phone: '8888888888', is_online: true };
      const mockUpdatedRows = [{ id: VALID_ORDER_ID }];
      const selectMock = vi.fn().mockResolvedValue({ data: mockUpdatedRows, error: null });
      const inMock = vi.fn().mockReturnValue({ select: selectMock });
      const isSpy = vi.fn();
      const isChain = { is: isSpy, in: inMock } as unknown as ReturnType<typeof isSpy>;
      isSpy.mockReturnValue(isChain);

      const finalUpdateChain = {
        update: () => ({
          eq: () => ({
            is: isSpy,
          }),
        }),
      };

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { rider_id: null, rapido_booked_at: null }, error: null }) }) }) }) // early check
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockOrder, error: null }) }) }) }) // order details
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: mockRider, error: null }) }) }) }) // rider phone
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) }) // active orders
        .mockReturnValueOnce(finalUpdateChain as unknown as ReturnType<typeof mocks.mockFrom>);

      await acceptOrder('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(isSpy).toHaveBeenCalledWith('rapido_booked_at', null);
    });
  });

  // ─── startRiding ──────────────────────────────────────────────────
  describe('startRiding', () => {
    it('should reject when rider session is invalid', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

      const result = await startRiding('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized');
    });

    it('should reject when rider session ID does not match riderId param', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({
        success: true,
        session: { id: 'different-rider-id', name: 'Other', phone: '1111111111' },
      });

      const result = await startRiding('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized: rider session does not match');
    });

    it('should reject invalid UUID', async () => {
      const result = await startRiding('valid_token', 'bad-id', VALID_RIDER_ID);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid order or rider ID');
    });

    it('should return error when order belongs to a different rider', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: 'other-rider-id', order_status: 'ready' },
              error: null,
            }),
          }),
        }),
      });

      const result = await startRiding('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Not your order');
    });

    it('should succeed when order is already out_for_delivery', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'out_for_delivery' },
              error: null,
            }),
          }),
        }),
      });

      const result = await startRiding('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
    });

    it('VC-5.2: refuses ready -> out_for_delivery without a verified pickup code', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'ready', manual_dispatch: true },
              error: null,
            }),
          }),
        }),
      });

      const result = await startRiding('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/pickup code/i);
      // Must never write out_for_delivery without proof: only the order read happens.
      expect(mocks.mockFrom.mock.calls.map((c) => c[0])).toEqual(['orders']);
      expect(revalidateMocks.revalidatePath).not.toHaveBeenCalled();
    });

    it('VC-5.2: refuses preparing -> out_for_delivery without a verified pickup code', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'preparing', manual_dispatch: true },
              error: null,
            }),
          }),
        }),
      });

      const result = await startRiding('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/pickup code/i);
      expect(mocks.mockFrom.mock.calls.map((c) => c[0])).toEqual(['orders']);
    });
  });

  // ─── markOrderAsDeliveredRider ─────────────────────────────────────
  describe('markOrderAsDeliveredRider', () => {
    it('should reject when rider session is invalid', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

      const result = await markOrderAsDeliveredRider('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized');
    });

    it('should reject when rider session ID does not match riderId param', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({
        success: true,
        session: { id: 'different-rider-id', name: 'Other', phone: '1111111111' },
      });

      const result = await markOrderAsDeliveredRider('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized: rider session does not match');
    });

    it('should reject invalid UUID', async () => {
      const result = await markOrderAsDeliveredRider('valid_token', 'bad-id', VALID_RIDER_ID);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid order or rider ID');
    });

    it('should return error when order belongs to a different rider', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: 'other-rider', order_status: 'out_for_delivery', rider_earning: 500 },
              error: null,
            }),
          }),
        }),
      });

      const result = await markOrderAsDeliveredRider('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Not your order');
    });

    it('should return error when order status is not out_for_delivery', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'ready', rider_earning: 500 },
              error: null,
            }),
          }),
        }),
      });

      const result = await markOrderAsDeliveredRider('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Order must be out for delivery');
    });

    it('should call deliver_order RPC on valid request', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'out_for_delivery', rider_earning: 650, lat: 24.79, lng: 85.01, pickup_otp_verified_at: '2026-10-19T10:00:00.000Z' },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockRiderLocationQuery);

      mocks.mockRpc.mockResolvedValueOnce({ error: null });

      const result = await markOrderAsDeliveredRider('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(mocks.mockRpc).toHaveBeenCalledWith('deliver_order', {
        p_order_id: VALID_ORDER_ID,
        p_rider_id: VALID_RIDER_ID,
        p_rider_earning: 650,
      });
    });

    it('recomputes the payout from distance when rider_earning is not set', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: {
                rider_id: VALID_RIDER_ID,
                order_status: 'out_for_delivery',
                rider_earning: 0,
                distance_km: 5.0,
                lat: 24.79,
                lng: 85.01,
                pickup_otp_verified_at: '2026-10-19T10:00:00.000Z',
              },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockRiderLocationQuery);

      mocks.mockRpc.mockResolvedValueOnce({ error: null });

      await markOrderAsDeliveredRider('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(mocks.mockRpc).toHaveBeenCalledWith('deliver_order', {
        p_order_id: VALID_ORDER_ID,
        p_rider_id: VALID_RIDER_ID,
        p_rider_earning: 60,
      });
    });

    it('recomputes a missing payout from distance using the non-default rider payout config', async () => {
      vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce({
        flatUpTo2Km: 30,
        perKmAbove2: 20,
      });
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: {
                rider_id: VALID_RIDER_ID,
                order_status: 'out_for_delivery',
                rider_earning: 0,
                distance_km: 3.3,
                delivery_fee: 0,
                lat: 24.79,
                lng: 85.01,
                pickup_otp_verified_at: '2026-10-19T10:00:00.000Z',
              },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockRiderLocationQuery);

      mocks.mockRpc.mockResolvedValueOnce({ error: null });

      await markOrderAsDeliveredRider('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(mocks.mockRpc).toHaveBeenCalledWith('deliver_order', {
        p_order_id: VALID_ORDER_ID,
        p_rider_id: VALID_RIDER_ID,
        p_rider_earning: 66,
      });
    });

    it('should return error on RPC failure', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'out_for_delivery', rider_earning: 600, lat: 24.79, lng: 85.01, pickup_otp_verified_at: '2026-10-19T10:00:00.000Z' },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockRiderLocationQuery);

      mocks.mockRpc.mockResolvedValueOnce({ error: { message: 'RPC failed' } });

      const result = await markOrderAsDeliveredRider('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('RPC failed');
    });

    it('refuses a stale stored fix even when it is at the drop pin', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: {
                rider_id: VALID_RIDER_ID,
                order_status: 'out_for_delivery',
                rider_earning: 650,
                lat: 24.79,
                lng: 85.01,
                pickup_otp_verified_at: '2026-10-19T10:00:00.000Z',
              },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockStaleRiderLocationQuery);

      const result = await markOrderAsDeliveredRider('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Delivery proof missing: rider location unavailable');
      expect(mocks.mockRpc).not.toHaveBeenCalled();
    });

    it('refuses a stored fix with no freshness timestamp', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: {
                rider_id: VALID_RIDER_ID,
                order_status: 'out_for_delivery',
                rider_earning: 650,
                lat: 24.79,
                lng: 85.01,
                pickup_otp_verified_at: '2026-10-19T10:00:00.000Z',
              },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { current_location: { lat: 24.79, lng: 85.01 } },
              error: null,
            }),
          }),
        }),
      });

      const result = await markOrderAsDeliveredRider('valid_token', VALID_ORDER_ID, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Delivery proof missing: rider location unavailable');
      expect(mocks.mockRpc).not.toHaveBeenCalled();
    });

    it('rejects delivering batch stop 2 before stop 1 is delivered (F11)', async () => {
      const orderId2 = '22222222-2222-3333-4444-555555555555';
      const batchId = 'b1-aaaa-bbbb-cccc-dddddddddddd';
      // order is stop 2
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'out_for_delivery', rider_earning: 60, batch_id: batchId, batch_index: 2, lat: 24.79, lng: 85.01, pickup_otp_verified_at: '2026-10-19T10:00:00.000Z' },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockRiderLocationQuery);
      // first stop not delivered
      mocks.mockFrom.mockReturnValueOnce(firstStopQuery([{ order_status: 'out_for_delivery' }]));
      mocks.mockRpc.mockResolvedValueOnce({ error: null });

      const result = await markOrderAsDeliveredRider('valid_token', orderId2, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Batch: deliver stop 1 first');
      expect(mocks.mockRpc).not.toHaveBeenCalled();
    });

    it('allows stop 2 when stop 1 is delivered', async () => {
      const orderId2 = '22222222-2222-3333-4444-555555555555';
      const batchId = 'b1-aaaa-bbbb-cccc-dddddddddddd';
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'out_for_delivery', rider_earning: 60, batch_id: batchId, batch_index: 2, lat: 24.79, lng: 85.01, pickup_otp_verified_at: '2026-10-19T10:00:00.000Z' },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockRiderLocationQuery);
      mocks.mockFrom.mockReturnValueOnce(firstStopQuery([{ order_status: 'delivered' }]));
      mocks.mockRpc.mockResolvedValueOnce({ error: null });

      const result = await markOrderAsDeliveredRider('valid_token', orderId2, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(mocks.mockRpc).toHaveBeenCalledWith('deliver_order', {
        p_order_id: orderId2,
        p_rider_id: VALID_RIDER_ID,
        p_rider_earning: 60,
      });
    });

    it('allows stop 2 when stop 1 is cancelled', async () => {
      const orderId2 = '22222222-2222-3333-4444-555555555555';
      const batchId = 'b1-aaaa-bbbb-cccc-dddddddddddd';
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'out_for_delivery', rider_earning: 60, batch_id: batchId, batch_index: 2, lat: 24.79, lng: 85.01, pickup_otp_verified_at: '2026-10-19T10:00:00.000Z' },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockRiderLocationQuery);
      mocks.mockFrom.mockReturnValueOnce(firstStopQuery([{ order_status: 'cancelled' }]));
      mocks.mockRpc.mockResolvedValueOnce({ error: null });

      const result = await markOrderAsDeliveredRider('valid_token', orderId2, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(mocks.mockRpc).toHaveBeenCalledWith('deliver_order', {
        p_order_id: orderId2,
        p_rider_id: VALID_RIDER_ID,
        p_rider_earning: 60,
      });
    });

    it('allows stop 2 when the stop 1 sibling is missing', async () => {
      const orderId2 = '22222222-2222-3333-4444-555555555555';
      const batchId = 'b1-aaaa-bbbb-cccc-dddddddddddd';
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'out_for_delivery', rider_earning: 60, batch_id: batchId, batch_index: 2, lat: 24.79, lng: 85.01, pickup_otp_verified_at: '2026-10-19T10:00:00.000Z' },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockRiderLocationQuery);
      mocks.mockFrom.mockReturnValueOnce(firstStopQuery([]));
      mocks.mockRpc.mockResolvedValueOnce({ error: null });

      const result = await markOrderAsDeliveredRider('valid_token', orderId2, VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(mocks.mockRpc).toHaveBeenCalledWith('deliver_order', {
        p_order_id: orderId2,
        p_rider_id: VALID_RIDER_ID,
        p_rider_earning: 60,
      });
    });

    it('refuses stop 2 delivery when the stop 1 lookup fails with a database error', async () => {
      const orderId2 = '22222222-2222-3333-4444-555555555555';
      const batchId = 'b1-aaaa-bbbb-cccc-dddddddddddd';
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'out_for_delivery', rider_earning: 60, batch_id: batchId, batch_index: 2, lat: 24.79, lng: 85.01, pickup_otp_verified_at: '2026-10-19T10:00:00.000Z' },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockRiderLocationQuery);
      mocks.mockFrom.mockReturnValueOnce(firstStopQuery(null, { message: 'timeout', code: '57014' }));

      const result = await markOrderAsDeliveredRider('valid_token', orderId2, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/could not verify batch delivery order/i);
      expect(mocks.mockRpc).not.toHaveBeenCalled();
    });

    it('refuses stop 2 delivery when duplicate stop 1 rows exist', async () => {
      const orderId2 = '22222222-2222-3333-4444-555555555555';
      const batchId = 'b1-aaaa-bbbb-cccc-dddddddddddd';
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: () => Promise.resolve({
              data: { rider_id: VALID_RIDER_ID, order_status: 'out_for_delivery', rider_earning: 60, batch_id: batchId, batch_index: 2, lat: 24.79, lng: 85.01, pickup_otp_verified_at: '2026-10-19T10:00:00.000Z' },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockFrom.mockReturnValueOnce(mockRiderLocationQuery);
      mocks.mockFrom.mockReturnValueOnce(firstStopQuery([
        { order_status: 'delivered' },
        { order_status: 'delivered' },
      ]));

      const result = await markOrderAsDeliveredRider('valid_token', orderId2, VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toMatch(/could not verify batch delivery order/i);
      expect(mocks.mockRpc).not.toHaveBeenCalled();
    });
  });

  // ─── updateLocation ──────────────────────────────────────────────
  describe('updateLocation', () => {
    it('should reject invalid UUID', async () => {
      const result = await updateLocation('valid_token', 'bad-id', 28.61, 77.20);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid rider ID');
    });

    it('should reject when rider session is invalid', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

      const result = await updateLocation('valid_token', VALID_RIDER_ID, 28.61, 77.20);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized');
    });

    it('should reject when rider session ID does not match riderId', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({
        success: true,
        session: { id: 'different-rider-id', name: 'Other', phone: '1111111111' },
      });

      const result = await updateLocation('valid_token', VALID_RIDER_ID, 28.61, 77.20);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized: rider session does not match');
    });

    it('should write through the shared recordRiderLocation writer with a valid session', async () => {
      writeMocks.recordRiderLocation.mockResolvedValueOnce({ success: true });

      const result = await updateLocation('valid_token', VALID_RIDER_ID, 28.6139, 77.209);

      expect(result.success).toBe(true);
      expect(writeMocks.recordRiderLocation).toHaveBeenCalledWith(VALID_RIDER_ID, 28.6139, 77.209);
    });

    it('should surface the shared writer error when the write fails', async () => {
      writeMocks.recordRiderLocation.mockResolvedValueOnce({ success: false, error: 'DB down' });

      const result = await updateLocation('valid_token', VALID_RIDER_ID, 28.6139, 77.209);

      expect(result).toEqual({ success: false, error: 'DB down' });
    });
  });

  // ─── setRiderOnline ──────────────────────────────────────────────
  describe('setRiderOnline', () => {
    it('should reject invalid UUID', async () => {
      const result = await setRiderOnline('valid_token', 'bad-id', true);
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid rider ID');
    });

    it('should reject when rider session is invalid', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

      const result = await setRiderOnline('valid_token', VALID_RIDER_ID, true);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized');
    });

    it('should reject when rider session ID does not match riderId', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({
        success: true,
        session: { id: 'different-rider-id', name: 'Other', phone: '1111111111' },
      });

      const result = await setRiderOnline('valid_token', VALID_RIDER_ID, true);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized: rider session does not match');
    });

    it('should update is_online to true with valid session', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        update: () => ({
          eq: () => Promise.resolve({ error: null }),
        }),
      });

      const result = await setRiderOnline('valid_token', VALID_RIDER_ID, true);

      expect(result.success).toBe(true);
      expect(mocks.mockFrom).toHaveBeenCalledWith('riders');
    });

    it('should update is_online to false with valid session', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        update: () => ({
          eq: () => Promise.resolve({ error: null }),
        }),
      });

      const result = await setRiderOnline('valid_token', VALID_RIDER_ID, false);

      expect(result.success).toBe(true);
    });

    it('should return error on DB failure', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        update: () => ({
          eq: () => Promise.resolve({ error: { message: 'Update failed' } }),
        }),
      });

      const result = await setRiderOnline('valid_token', VALID_RIDER_ID, true);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Update failed');
    });
  });

  // ─── getRiderStats ────────────────────────────────────────────────
  describe('getRiderStats', () => {
    it('should return zero stats for invalid UUID', async () => {
      const result = await getRiderStats('bad-id');

      expect(result.totalDeliveries).toBe(0);
      expect(result.totalEarnings).toBe(0);
      expect(result.todayDeliveries).toBe(0);
      expect(result.todayEarnings).toBe(0);
      expect(result.todayDistanceKm).toBe(0);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('returns totals plus today and week aggregates from one order read and the ledger summary', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      mocks.mockSingle.mockResolvedValueOnce({
        data: { total_deliveries: 42, total_earnings: 25000, outstanding_penalty_debt: 0 },
        error: null,
      });
      mocks.mockGte.mockResolvedValueOnce({
        data: [
          { rider_earning: 550, distance_km: 5.0, delivered_at: '2026-11-09T04:00:00.000Z' },
          { rider_earning: 600, distance_km: 10.0, delivered_at: '2025-01-01T00:00:00.000Z' },
        ],
        error: null,
      });
      mocks.mockRpc.mockResolvedValueOnce({
        data: {
          days: [
            { date: '2026-11-09', deliveredEarnings: 550, cancelledEarnings: 0, otherEarnings: 0 },
            { date: '2026-11-02', deliveredEarnings: 400, cancelledEarnings: 150, otherEarnings: 50 },
          ],
        },
        error: null,
      });

      const result = await getRiderStats(VALID_RIDER_ID, 'valid_token');

      expect(result.totalDeliveries).toBe(42);
      expect(result.totalEarnings).toBe(25000);
      expect(result.todayDeliveries).toBe(1);
      expect(result.todayEarnings).toBe(550);
      expect(result.todayDistanceKm).toBe(5);
      expect(result.weekDeliveries).toBe(2);
      expect(result.weekEarnings).toBe(1150);
      expect(mocks.mockRpc).toHaveBeenCalledWith('get_rider_earning_activity_summary', {
        p_rider_id: VALID_RIDER_ID,
        p_start: '2026-11-09',
        p_end: '2026-11-09',
      });
    });

    it('counts cancelled-after-pickup and return-leg earnings from the ledger while deliveries track delivered orders only', async () => {
      vi.setSystemTime(new Date('2026-11-10T12:00:00+05:30'));
      mocks.mockSingle.mockResolvedValueOnce({
        data: { total_deliveries: 2, total_earnings: 81, outstanding_penalty_debt: 0 },
        error: null,
      });
      mocks.mockGte.mockResolvedValueOnce({
        data: [
          { rider_earning: 41, distance_km: 2.0, delivered_at: '2026-11-10T04:00:00.000Z' },
          { rider_earning: null, distance_km: 3.0, delivered_at: '2026-11-10T05:00:00.000Z' },
        ],
        error: null,
      });
      mocks.mockRpc.mockResolvedValueOnce({
        data: {
          days: [
            { date: '2026-11-10', deliveredEarnings: 41, cancelledEarnings: 48, otherEarnings: 20 },
            { date: '2026-11-09', deliveredEarnings: 0, cancelledEarnings: 0, otherEarnings: 30 },
          ],
        },
        error: null,
      });

      const result = await getRiderStats(VALID_RIDER_ID, 'valid_token');

      expect(result.todayEarnings).toBe(109);
      expect(result.todayDeliveries).toBe(2);
      expect(result.todayDistanceKm).toBe(5);
      expect(result.weekEarnings).toBe(139);
      expect(result.weekDeliveries).toBe(2);
    });

    it('excludes soft-deleted delivered orders from the week read', async () => {
      mocks.mockSingle.mockResolvedValueOnce({
        data: { total_deliveries: 1, total_earnings: 41 },
        error: null,
      });
      mocks.mockGte.mockResolvedValueOnce({ data: [], error: null });

      await getRiderStats(VALID_RIDER_ID, 'valid_token');

      expect(mocks.mockIs).toHaveBeenCalledWith('deleted_at', null);
    });

    it('should handle null rider data gracefully', async () => {
      mocks.mockSingle.mockResolvedValueOnce({ data: null, error: null });
      mocks.mockGte.mockResolvedValueOnce({ data: [], error: null });

      const result = await getRiderStats(VALID_RIDER_ID, 'valid_token');

      expect(result.totalDeliveries).toBe(0);
      expect(result.totalEarnings).toBe(0);
      expect(result.todayDeliveries).toBe(0);
      expect(result.todayEarnings).toBe(0);
      expect(result.weekDeliveries).toBe(0);
      expect(result.weekEarnings).toBe(0);
    });

    it('returns zero stats when the ledger activity summary errors', async () => {
      mocks.mockSingle.mockResolvedValueOnce({
        data: { total_deliveries: 2, total_earnings: 94 },
        error: null,
      });
      mocks.mockGte.mockResolvedValueOnce({ data: [], error: null });
      mocks.mockRpc.mockResolvedValueOnce({ data: null, error: { message: 'boom' } });

      const result = await getRiderStats(VALID_RIDER_ID, 'valid_token');

      expect(result.totalDeliveries).toBe(0);
      expect(result.todayEarnings).toBe(0);
      expect(result.weekEarnings).toBe(0);
    });

    it('returns the rider outstanding penalty debt alongside the stats', async () => {
      mocks.mockSingle.mockResolvedValueOnce({
        data: { total_deliveries: 0, total_earnings: 0, outstanding_penalty_debt: 250 },
        error: null,
      });
      mocks.mockGte.mockResolvedValueOnce({ data: [], error: null });

      const result = await getRiderStats(VALID_RIDER_ID, 'valid_token');

      expect(result.outstandingPenaltyDebt).toBe(250);
      expect(result).not.toHaveProperty('todayNightlyBonus');
      expect(result).not.toHaveProperty('todayDeliveryFees');
      expect(result).not.toHaveProperty('todayPickupPay');
    });

    it('returns zero stats when the week read rejects', async () => {
      mocks.mockSingle.mockResolvedValueOnce({
        data: { total_deliveries: 1, total_earnings: 40 },
        error: null,
      });
      mocks.mockGte.mockRejectedValueOnce(new Error('network down'));

      const result = await getRiderStats(VALID_RIDER_ID, 'valid_token');

      expect(result.totalDeliveries).toBe(0);
      expect(result.todayDeliveries).toBe(0);
      expect(result.weekEarnings).toBe(0);
    });
  });

  // ─── getRiderActiveOrders ────────────────────────────────────────
  describe('getRiderActiveOrders', () => {
    it('returns empty data when the orders read rejects', async () => {
      mocks.mockLimit.mockRejectedValueOnce(new Error('network down'));

      const result = await getRiderActiveOrders(VALID_RIDER_ID, 'valid_token');

      expect(result).toEqual({ data: [] });
    });
  });

  // ─── getRiderPendingReturns ──────────────────────────────────────
  describe('getRiderPendingReturns', () => {
    it('returns an empty list when the returns read rejects', async () => {
      mocks.mockEq
        .mockReturnValueOnce(mocks.mockEq())
        .mockRejectedValueOnce(new Error('network down'));

      const result = await getRiderPendingReturns('valid_token');

      expect(result).toEqual([]);
    });
  });

  // ─── getRiderEarningHistory ─────────────────────────────────────
  describe('getRiderEarningHistory', () => {
    const emptyBucket = {
      deliveredEarnings: 0,
      cancelledEarnings: 0,
      otherEarnings: 0,
      penaltyTotal: 0,
      netTotal: 0,
      deliveries: 0,
    };

    interface ReadOverrides {
      activity?: { data: unknown; error?: unknown };
      ledger?: { data: unknown; error?: unknown };
      position?: { data: unknown; error?: unknown };
      payments?: { data: unknown; error?: unknown };
      settlement?: { data: unknown; error?: unknown };
      penalties?: { data: unknown; error?: unknown };
      returns?: { data: unknown; error?: unknown };
      applied?: { data: unknown; error?: unknown };
    }

    const emptyPosition = {
      rider_id: VALID_RIDER_ID,
      outstanding_earnings: 0,
      held_earnings: 0,
      held_count: 0,
      earnings_by_kind: { delivery: 0, cancelled_after_pickup: 0, return_leg: 0 },
      unapplied_penalties: 0,
      debt_outstanding: 0,
      cash_payable: 0,
      pending: null,
      last_payment: null,
      confirmed_paid_total: 0,
      confirmed_payments_count: 0,
    };

    function mockReads(overrides: ReadOverrides = {}) {
      const activity = overrides.activity ?? { data: { days: [] }, error: null };
      const ledger = overrides.ledger ?? { data: { total: 0, entries: [] }, error: null };
      const position = overrides.position ?? { data: emptyPosition, error: null };
      const payments = overrides.payments ?? { data: { total: 0, payments: [] }, error: null };
      const settlement = overrides.settlement ?? { data: null, error: null };
      const penalties = overrides.penalties ?? { data: [], error: null };
      const returns = overrides.returns ?? { data: [], error: null };
      const applied = overrides.applied ?? { data: [], error: null };

      mocks.mockRpc.mockImplementation(async (fn: string) => {
        if (fn === 'get_rider_earning_activity_summary') return activity;
        if (fn === 'get_rider_ledger_entries') return ledger;
        if (fn === 'get_rider_settlement_position') return position;
        if (fn === 'get_rider_payment_history') return payments;
        return { error: null };
      });

      mocks.mockFrom.mockImplementation((table: string) => {
        if (table === 'rider_settlements') {
          const chain = {
            select: () => chain,
            eq: () => chain,
            maybeSingle: () => Promise.resolve(settlement),
          };
          return chain;
        }
        if (table === 'order_returns') {
          const chain: Record<string, unknown> & { then?: unknown } = {
            select: () => chain,
            eq: (column: string) => {
              if (column === 'penalty_applied_settlement_id') {
                return Promise.resolve(applied);
              }
              return chain;
            },
            gt: () => ({ is: () => ({ is: () => ({ is: () => Promise.resolve(penalties) }) }) }),
            in: () => ({
              gte: () => ({
                order: () => ({
                  limit: () => Promise.resolve(returns),
                }),
              }),
            }),
          };
          return chain;
        }
        return {};
      });
    }

    afterEach(() => {
      vi.useRealTimers();
    });

    it('builds seven IST week days and 4-6 clipped month weeks from the ledger activity summary', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      mockReads({
        activity: {
          data: {
            days: [{
              date: '2026-11-09',
              deliveredEarnings: 100,
              cancelledEarnings: 50,
              otherEarnings: 20,
              penaltyTotal: 30,
              netTotal: 140,
              deliveries: 1,
            }],
          },
          error: null,
        },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');
      expect(result.success).toBe(true);
      const data = result.data!;

      expect(data.weekDays).toHaveLength(7);
      expect(data.outstandingPenaltyDebt).toBe(0);
      expect(data.weekDays.map((day) => day.date)).toEqual([
        '2026-11-09',
        '2026-11-10',
        '2026-11-11',
        '2026-11-12',
        '2026-11-13',
        '2026-11-14',
        '2026-11-15',
      ]);
      expect(data.weekDays[0]).toEqual({
        date: '2026-11-09',
        deliveredEarnings: 100,
        cancelledEarnings: 50,
        otherEarnings: 20,
        penaltyTotal: 30,
        netTotal: 140,
        deliveries: 1,
      });
      expect(data.monthWeeks.map((week) => week.label)).toEqual([
        'W1', 'W2', 'W3', 'W4', 'W5', 'W6',
      ]);
      expect(data.monthWeeks[0]).toEqual({
        startDate: '2026-11-01',
        endDate: '2026-11-01',
        label: 'W1',
        ...emptyBucket,
      });
      expect(data.monthWeeks[2]).toEqual({
        startDate: '2026-11-09',
        endDate: '2026-11-15',
        label: 'W3',
        deliveredEarnings: 100,
        cancelledEarnings: 50,
        otherEarnings: 20,
        penaltyTotal: 30,
        netTotal: 140,
        deliveries: 1,
      });
      expect(data.monthWeeks[5]).toEqual({
        startDate: '2026-11-30',
        endDate: '2026-11-30',
        label: 'W6',
        ...emptyBucket,
      });
      expect(mocks.mockRpc).toHaveBeenCalledWith('get_rider_earning_activity_summary', {
        p_rider_id: VALID_RIDER_ID,
        p_start: '2026-11-01',
        p_end: '2026-11-30',
      });
    });

    it('keeps prior-month days in weekDays but not in monthWeeks', async () => {
      vi.setSystemTime(new Date('2026-12-01T12:00:00+05:30'));
      mockReads({
        activity: {
          data: {
            days: [
              { date: '2026-11-30', deliveredEarnings: 40, cancelledEarnings: 0, otherEarnings: 0, penaltyTotal: 0, netTotal: 40, deliveries: 1 },
              { date: '2026-12-01', deliveredEarnings: 60, cancelledEarnings: 0, otherEarnings: 0, penaltyTotal: 0, netTotal: 60, deliveries: 1 },
            ],
          },
          error: null,
        },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');
      const data = result.data!;

      expect(data.weekDays[0].date).toBe('2026-11-30');
      expect(data.weekDays[0].deliveredEarnings).toBe(40);
      expect(data.weekDays[1].date).toBe('2026-12-01');
      expect(data.weekDays[1].deliveredEarnings).toBe(60);

      expect(data.monthWeeks).toHaveLength(5);
      expect(data.monthWeeks[0].startDate).toBe('2026-12-01');
      expect(data.monthWeeks.reduce((sum, week) => sum + week.deliveries, 0)).toBe(1);
      expect(data.monthWeeks.some((week) => week.startDate === '2026-11-30')).toBe(false);
    });

    it('caps penalties at 50 and maps ledger order activity newest first', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      const base = Date.parse('2026-11-09T04:00:00.000Z');
      const deliveredEntries = Array.from({ length: 21 }, (_, index) => ({
        id: `d-${index}`,
        source_kind: 'delivery',
        source_id: `order-d-${index}`,
        order_id: `order-d-${index}`,
        reference: `D${index}`,
        earned_at: new Date(base + index * 60_000).toISOString(),
        amount: 10,
      }));
      const returnRows = Array.from({ length: 51 }, (_, index) => ({
        id: `r-${index}`,
        order_id: VALID_ORDER_ID,
        status: 'returned',
        return_leg_earning: 0,
        penalty_amount: 10,
        penalty_reason: 'Late',
        confirmed_at: new Date(base + index * 60_000).toISOString(),
        orders: { friendly_id: `R${index}` },
      }));

      mockReads({
        ledger: {
          data: { total: deliveredEntries.length, entries: deliveredEntries.slice().reverse() },
          error: null,
        },
        returns: { data: returnRows, error: null },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');
      const data = result.data!;

      expect(data.penalties).toHaveLength(50);
      expect(data.penalties[0].id).toBe('r-0');
      expect(data.recentOrders).toHaveLength(20);
      expect(data.recentOrders[0].orderId).toBe('order-d-20');
      expect(data.recentOrders[0].amount).toBe(10);
      expect(mocks.mockRpc).toHaveBeenCalledWith('get_rider_ledger_entries', {
        p_rider_id: VALID_RIDER_ID,
        p_limit: 100,
        p_offset: 0,
      });
    });

    it('surfaces paid cancelled-after-pickup ledger entries and hides zero-valued ones', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      mockReads({
        activity: {
          data: {
            days: [{
              date: '2026-11-09',
              deliveredEarnings: 0,
              cancelledEarnings: 84,
              otherEarnings: 0,
              penaltyTotal: 0,
              netTotal: 84,
              deliveries: 0,
            }],
          },
          error: null,
        },
        ledger: {
          data: {
            total: 4,
            entries: [
              { id: 'c-new', source_kind: 'cancelled_after_pickup', source_id: 'c-new', order_id: 'c-new', reference: 'C2', earned_at: '2026-11-09T05:00:00.000Z', amount: 35 },
              { id: 'c-old', source_kind: 'cancelled_after_pickup', source_id: 'c-old', order_id: 'c-old', reference: 'C1', earned_at: '2026-11-09T04:00:00.000Z', amount: 49 },
              { id: 'c-zero', source_kind: 'cancelled_after_pickup', source_id: 'c-zero', order_id: 'c-zero', reference: 'C0', earned_at: '2026-11-09T06:00:00.000Z', amount: 0 },
              { id: 'c-null', source_kind: 'cancelled_after_pickup', source_id: 'c-null', order_id: 'c-null', reference: 'C9', earned_at: '2026-11-09T07:00:00.000Z', amount: null },
            ],
          },
          error: null,
        },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');
      const data = result.data!;

      expect(data.cancelledOrders).toEqual([
        { orderId: 'c-new', reference: 'C2', at: '2026-11-09T05:00:00.000Z', amount: 35 },
        { orderId: 'c-old', reference: 'C1', at: '2026-11-09T04:00:00.000Z', amount: 49 },
      ]);
      expect(data.weekDays[0].cancelledEarnings).toBe(84);
      expect(data.weekDays[0].netTotal).toBe(84);
    });

    it('returns ledger-resolved amounts as stored without app-side recomputation', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      mockReads({
        activity: {
          data: {
            days: [{
              date: '2026-11-09',
              deliveredEarnings: 120,
              cancelledEarnings: 0,
              otherEarnings: 0,
              penaltyTotal: 0,
              netTotal: 120,
              deliveries: 2,
            }],
          },
          error: null,
        },
        ledger: {
          data: {
            total: 2,
            entries: [
              { id: 'd-stored', source_kind: 'delivery', source_id: 'd-stored', order_id: 'd-stored', reference: 'D1', earned_at: '2026-11-09T04:00:00.000Z', amount: 84 },
              { id: 'd-null', source_kind: 'delivery', source_id: 'd-null', order_id: 'd-null', reference: 'D2', earned_at: '2026-11-09T03:00:00.000Z', amount: 36 },
            ],
          },
          error: null,
        },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');
      const data = result.data!;

      expect(data.weekDays[0].deliveredEarnings).toBe(120);
      expect(data.recentOrders).toEqual([
        { orderId: 'd-stored', reference: 'D1', at: '2026-11-09T04:00:00.000Z', amount: 84 },
        { orderId: 'd-null', reference: 'D2', at: '2026-11-09T03:00:00.000Z', amount: 36 },
      ]);
    });

    it('returns the current-week settlement with applied penalties', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      mockReads({
        settlement: {
          data: {
            id: 'settlement-1',
            total_earnings: 100,
            total_amount: 69,
            settled_at: '2026-11-09T07:30:00.000Z',
            notes: 'paid in cash',
          },
          error: null,
        },
        applied: { data: [{ penalty_amount: 31 }], error: null },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');

      expect(result.data!.settlement).toEqual({
        settledAmount: 69,
        settledAt: '2026-11-09T07:30:00.000Z',
        notes: 'paid in cash',
        penaltiesApplied: 31,
        debtAbsorbed: 0,
      });
    });

    it('shows penalties applied by a settlement that were confirmed in earlier weeks', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      mockReads({
        settlement: {
          data: {
            id: 'settlement-1',
            total_earnings: 200,
            total_amount: 150,
            settled_at: '2026-11-09T07:30:00.000Z',
            notes: null,
          },
          error: null,
        },
        applied: { data: [{ penalty_amount: 40 }, { penalty_amount: 10 }], error: null },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');

      expect(result.data!.settlement).toMatchObject({
        settledAmount: 150,
        penaltiesApplied: 50,
        debtAbsorbed: 0,
      });
    });

    it('reports carried debt the settlement absorbed before paying cash', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      mockReads({
        settlement: {
          data: {
            id: 'settlement-1',
            total_earnings: 200,
            total_amount: 170,
            settled_at: '2026-11-09T07:30:00.000Z',
            notes: null,
          },
          error: null,
        },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');

      expect(result.data!.settlement).toMatchObject({
        settledAmount: 170,
        penaltiesApplied: 0,
        debtAbsorbed: 30,
      });
    });

    it('returns the outstanding penalty debt and position when no settlement row exists', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      const position = {
        ...emptyPosition,
        outstanding_earnings: 500,
        debt_outstanding: 250,
        cash_payable: 250,
      };
      mockReads({
        position: { data: position, error: null },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');

      expect(result.data!.settlement).toBeNull();
      expect(result.data!.outstandingPenaltyDebt).toBe(250);
      expect(result.data!.position).toMatchObject(position);
    });

    it('uses the authoritative position for debt and unapplied penalties', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      mockReads({
        position: {
          data: {
            ...emptyPosition,
            unapplied_penalties: 410,
            debt_outstanding: 250,
            pending: {
              id: 'pending-1',
              rider_id: VALID_RIDER_ID,
              status: 'pending',
              origin: 'live',
              legacy_settlement_id: null,
              earnings_total: 160,
              penalties_total: 410,
              debt_in: 250,
              debt_recovered: 160,
              debt_out: 90,
              cash_amount: 0,
              notes: null,
              created_at: '2026-11-09T08:00:00.000Z',
              confirmed_at: null,
              confirmed_by: null,
              cancelled_at: null,
              payment: null,
              items: [],
              periods: [],
            },
          },
          error: null,
        },
        settlement: {
          data: {
            id: 'settlement-1',
            total_earnings: 160,
            total_amount: 0,
            settled_at: '2026-11-09T07:30:00.000Z',
            notes: null,
          },
          error: null,
        },
        applied: { data: [{ penalty_amount: 410 }], error: null },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');

      expect(result.data!.settlement).toEqual({
        settledAmount: 0,
        settledAt: '2026-11-09T07:30:00.000Z',
        notes: null,
        penaltiesApplied: 410,
        debtAbsorbed: 0,
      });
      expect(result.data!.outstandingPenaltyDebt).toBe(250);
      expect(result.data!.unappliedPenaltyTotal).toBe(410);
      expect(result.data!.position?.pending?.id).toBe('pending-1');
    });

    it('returns confirmed payment history from the ledger RPC', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      const payment = {
        id: 'pay-1',
        settlement_id: 'req-1',
        amount: 442,
        confirmed_at: '2026-11-09T07:30:00.000Z',
        confirmed_by: 'owner',
        notes: 'cash',
        origin: 'live',
        earnings_total: 442,
        penalties_total: 0,
        debt_in: 0,
        debt_recovered: 0,
        debt_out: 0,
        periods: [{ week_start: '2026-11-02', week_end: '2026-11-08', amount: 442 }],
      };
      mockReads({
        payments: { data: { total: 1, payments: [payment] }, error: null },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');

      expect(result.data!.paymentHistory).toEqual([payment]);
      expect(result.data!.paymentHistoryTotal).toBe(1);
    });

    it('fails closed when the applied-penalty markers cannot be read', async () => {
      vi.setSystemTime(new Date('2026-11-09T12:00:00+05:30'));
      mockReads({
        settlement: {
          data: {
            id: 'settlement-1',
            total_earnings: 100,
            total_amount: 69,
            settled_at: '2026-11-09T07:30:00.000Z',
            notes: null,
          },
          error: null,
        },
        applied: { data: null, error: { message: 'boom' } },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');

      expect(result).toEqual({ success: false, error: 'Could not load earnings' });
    });

    it('fails with a client-safe error on an invalid session', async () => {
      mockReads();
      const result = await getRiderEarningHistory('not-a-uuid');

      expect(result).toEqual({ success: false, error: 'Invalid rider session' });
      expect(mocks.mockFrom).not.toHaveBeenCalled();
    });

    it('fails without DB reads when the session rider does not match', async () => {
      mockReads();
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({
        success: true,
        session: {
          id: 'ffffffff-eeee-dddd-cccc-bbbbbbbbbbbb',
          name: 'Other Rider',
          phone: '0000000000',
        },
      });

      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');

      expect(result).toEqual({
        success: false,
        error: 'Unauthorized: rider session does not match',
      });
      expect(mocks.mockFrom).not.toHaveBeenCalled();
    });

    it.each([
      ['activity'],
      ['ledger'],
      ['position'],
      ['payments'],
      ['settlement'],
      ['penalties'],
      ['returns'],
    ])('fails closed when the %s read errors', async (kind) => {
      const err = { message: 'boom' };
      mockReads({
        activity: { data: { days: [] }, error: kind === 'activity' ? err : null },
        ledger: { data: { total: 0, entries: [] }, error: kind === 'ledger' ? err : null },
        position: { data: emptyPosition, error: kind === 'position' ? err : null },
        payments: { data: { total: 0, payments: [] }, error: kind === 'payments' ? err : null },
        settlement: { data: null, error: kind === 'settlement' ? err : null },
        penalties: { data: [], error: kind === 'penalties' ? err : null },
        returns: { data: [], error: kind === 'returns' ? err : null },
      });
      const result = await getRiderEarningHistory(VALID_RIDER_ID, 'valid_token');

      expect(result).toEqual({ success: false, error: 'Could not load earnings' });
    });
  });

  // ─── getRiderActiveOrder ──────────────────────────────────────────
  describe('getRiderActiveOrder', () => {
    it('should return null for invalid UUID', async () => {
      const result = await getRiderActiveOrder('bad-id');
      expect(result).toBeNull();
    });

    it('should return active order when one exists', async () => {
      const mockOrder = { id: VALID_ORDER_ID, order_status: 'out_for_delivery', rider_id: VALID_RIDER_ID };
      mocks.mockLimit.mockResolvedValueOnce({ data: [mockOrder], error: null });

      const result = await getRiderActiveOrder(VALID_RIDER_ID, 'valid_token');

      expect(result).toEqual(mockOrder);
    });

    it('should return null when no active order exists', async () => {
      mocks.mockLimit.mockResolvedValueOnce({ data: [], error: null });

      const result = await getRiderActiveOrder(VALID_RIDER_ID, 'valid_token');

      expect(result).toBeNull();
    });

    it('BUG-011: returns null when the rider has been deactivated', async () => {
      // verifyRiderToken enforces is_active in the auth read — a deactivated
      // rider is rejected there, before any operational read.
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

      const result = await getRiderActiveOrder(VALID_RIDER_ID, 'valid_token');

      expect(result).toBeNull();
      expect(mocks.mockFrom).not.toHaveBeenCalledWith('orders');
    });
  });

  // ─── getUnassignedOrders ──────────────────────────────────────────
  describe('getUnassignedOrders', () => {
    it('should return unassigned orders ordered by created_at', async () => {
      const mockOrders = [
        { id: '33333333-3333-3333-3333-333333333333', order_status: 'preparing', rider_id: null, lat: 24.79, lng: 85.01, created_at: new Date().toISOString(), prep_deadline: null },
        { id: '44444444-4444-4444-4444-444444444444', order_status: 'ready', rider_id: null, lat: 24.79, lng: 85.02, created_at: new Date().toISOString(), prep_deadline: null },
      ];
      // rider is_online true, 0 active, candidates = mockOrders, no rejections
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(mockOrders))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getUnassignedOrders('valid_token');

      expect(result).toEqual(mockOrders);
      expect(mocks.mockFrom).toHaveBeenCalledWith('orders');
    });

    it('should return empty array when no unassigned orders', async () => {
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery([]))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getUnassignedOrders('valid_token');

      expect(result).toEqual([]);
    });

    it('should return empty array when rider is deactivated in database', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Invalid session' });

      const result = await getUnassignedOrders('valid_token');

      expect(result).toEqual([]);
    });

    it('GAP-7 [C7.1]: should exclude stale orders past prep_deadline + grace', async () => {
      const now = Date.now();
      const freshOrder = {
        id: '55555555-5555-5555-5555-555555555555',
        order_status: 'ready',
        rider_id: null,
        lat: 24.79,
        lng: 85.01,
        prep_deadline: new Date(now + 10 * 60 * 1000).toISOString(),
        created_at: new Date().toISOString(),
      };
      const staleOrder = {
        id: '66666666-6666-6666-6666-666666666666',
        order_status: 'ready',
        rider_id: null,
        lat: 24.79,
        lng: 85.02,
        prep_deadline: new Date(now - 25 * 60 * 1000).toISOString(),
        created_at: new Date().toISOString(),
      };
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery([freshOrder, staleOrder]))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getUnassignedOrders('valid_token');

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('55555555-5555-5555-5555-555555555555');
    });
  });

  // ─── getOffersForRider (Gap 2) ─────────────────────────────────
  describe('getOffersForRider', () => {
    it('should return { success: false } on invalid token', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Invalid session' });

      const result = await getOffersForRider('bad_token');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid session');
    });

    it('offline rider → []', async () => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: false }, error: null }) }) }),
      });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toEqual([]);
    });

    it('2 active orders → []', async () => {
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({
          select: () => ({
            eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [{ id: 'a' }, { id: 'b' }], error: null }) }) }),
          }),
        });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toEqual([]);
    });

    it('1 active out_for_delivery → []', async () => {
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({
          select: () => ({
            eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [{ id: 'active-1', order_status: 'out_for_delivery', lat: 24.79, lng: 85.01, distance_km: 2 }], error: null }) }) }),
          }),
        });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toEqual([]);
    });

    it('0 active → all candidates (non-stale, with lat/lng)', async () => {
      const candidates = [
        { id: '77777777-7777-7777-7777-777777777777', order_status: 'preparing', rider_id: null, lat: 24.79, lng: 85.01, distance_km: 2, prep_deadline: null, created_at: new Date().toISOString() },
        { id: '88888888-8888-8888-8888-888888888888', order_status: 'ready', rider_id: null, lat: 24.79, lng: 85.02, distance_km: 3, prep_deadline: null, created_at: new Date().toISOString() },
      ];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(2);
    });

    it('0 active → projects solo payout for a released parcel with null stored earning and frozen peak', async () => {
      vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce({
        flatUpTo2Km: 20,
        perKmAbove2: 12,
        returnPayEnabled: true,
        returnPayPerKm: 3,
        peakPayEnabled: false,
        peakPayStart: null,
        peakPayEnd: null,
        peakPayAmount: 0,
      });
      const candidates = [
        {
          id: '77777777-7777-7777-7777-777777777777',
          order_status: 'ready',
          rider_id: null,
          lat: 24.79,
          lng: 85.01,
          distance_km: 5,
          prep_deadline: null,
          created_at: new Date().toISOString(),
          rider_earning: null,
          rider_peak_pay: 15,
        },
      ];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(1);
      expect(result.data?.[0].rider_earning).toBe(90);
    });

    it('1 active ready first order + incompatible far candidate → no second-order offer', async () => {
      const active = [{
        id: 'active-1', order_status: 'ready', rider_id: VALID_RIDER_ID, restaurant_id: 'rest-1',
        batch_id: null, lat: 24.793, lng: 85.02, distance_km: 3.0, duration_seconds: 180,
        prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
        rider_earning: 20, rider_peak_pay: 0, rapido_booked_at: null,
        pickup_otp_verified_at: null, rider_started_at: null, food_ready_at: null,
      }];
      const candidates = [{
        id: '99999999-9999-9999-9999-999999999999', order_status: 'ready', rider_id: null,
        restaurant_id: 'rest-1', batch_id: null, lat: 24.95, lng: 85.15, distance_km: 5.0,
        duration_seconds: 500, prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
        rapido_booked_at: null,
      }];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true, current_location: { lat: 24.79, lng: 85.01 }, location_updated_at: new Date().toISOString() }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: active, error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) })
        .mockReturnValueOnce({ select: () => ({ in: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toEqual([]);
      expect(result.secondOrderOffer).toBeNull();
      expect(distanceMocks.getGoogleMapsRouteMatrixData).not.toHaveBeenCalled();
    });

    it('1 active preparing first order → no second-order offer and no candidate fetch', async () => {
      const active = [{
        id: 'active-1', order_status: 'preparing', rider_id: VALID_RIDER_ID, restaurant_id: 'rest-1',
        batch_id: null, lat: 24.793, lng: 85.02, distance_km: 3.0, duration_seconds: 180,
        prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
      }];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true, current_location: { lat: 24.79, lng: 85.01 }, location_updated_at: new Date().toISOString() }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: active, error: null }) }) }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toEqual([]);
      expect(result.secondOrderOffer).toBeNull();
      expect(mocks.mockFrom).toHaveBeenCalledTimes(2);
    });

    it('1 active ready first order + compatible ready candidate → secondOrderOffer generated', async () => {
      const active = [{
        id: 'aaaaaaaa-0000-0000-0000-000000000001', order_status: 'ready', rider_id: VALID_RIDER_ID,
        restaurant_id: 'rest-1', batch_id: null, lat: 24.793, lng: 85.02, distance_km: 1.0,
        duration_seconds: 180, prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
        rider_earning: 30, rider_peak_pay: 0, rapido_booked_at: null,
        pickup_otp_verified_at: null, rider_started_at: null, food_ready_at: null,
      }];
      const candidates = [{
        id: 'cccccccc-0000-0000-0000-000000000002', order_status: 'ready', rider_id: null,
        restaurant_id: 'rest-1', batch_id: null, lat: 24.793, lng: 85.025, distance_km: 1.5,
        duration_seconds: 240, prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
        rapido_booked_at: null, rider_peak_pay: 0, pickup_otp_verified_at: null, rider_started_at: null,
      }];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true, current_location: { lat: 24.79, lng: 85.01 }, location_updated_at: new Date().toISOString() }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: active, error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) })
        .mockReturnValueOnce({ select: () => ({ in: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toEqual([]);
      const offer = result.secondOrderOffer;
      expect(offer).not.toBeNull();
      expect(offer?.activeOrderId).toBe(active[0].id);
      expect(offer?.candidateOrderId).toBe(candidates[0].id);
      expect(offer?.stopOrder).toEqual([active[0].id, candidates[0].id]);
      expect(offer?.combinedPayout).toBe(offer!.firstStopPayout.total + offer!.secondStopPayout.total);
      expect(offer?.additionalEarning).toBe(offer!.combinedPayout - offer!.currentEarning);
      expect(offer?.firstStopPayout.orderId).toBe(active[0].id);
      expect(offer?.secondStopPayout.orderId).toBe(candidates[0].id);
      expect(offer?.route.legs.restaurantToFirstStop).toEqual({ distanceKm: 1.0, durationSeconds: 180 });
      expect(offer?.route.legs.restaurantToSecondStop).toEqual({ distanceKm: 1.5, durationSeconds: 240 });
      expect(offer?.version).toBeTruthy();
      expect(distanceMocks.getGoogleMapsRouteMatrixData).not.toHaveBeenCalled();
      expect(distanceMocks.getGoogleMapsTripRouteData).not.toHaveBeenCalled();
    });

    it('rejected within cooldown → excluded', async () => {
      const candidates = [
        { id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', order_status: 'preparing', rider_id: null, lat: 24.79, lng: 85.01, distance_km: 2, prep_deadline: null, created_at: new Date().toISOString() },
      ];
      const rejections = [{ order_id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', rejected_at: new Date().toISOString() }];

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: rejections, error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toEqual([]);
    });

    it('rejection older than cooldown → included', async () => {
      const candidates = [
        { id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', order_status: 'preparing', rider_id: null, lat: 24.79, lng: 85.01, distance_km: 2, prep_deadline: null, created_at: new Date().toISOString() },
      ];
      const oldRejectedAt = new Date(Date.now() - (OFFER_REJECT_COOLDOWN_SECONDS + 10) * 1000).toISOString();
      const rejections = [{ order_id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', rejected_at: oldRejectedAt }];

      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: rejections, error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(1);
    });

    it('excludes candidates with null lat/lng', async () => {
      const candidates = [
        { id: 'dddddddd-dddd-dddd-dddd-dddddddddddd', order_status: 'preparing', rider_id: null, lat: null, lng: null, distance_km: 2, prep_deadline: null, created_at: new Date().toISOString() },
        { id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee', order_status: 'preparing', rider_id: null, lat: 24.79, lng: 85.01, distance_km: 2, prep_deadline: null, created_at: new Date().toISOString() },
      ];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(1);
      expect(result.data![0].id).toBe('eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee');
    });

    it('second-order offer uses local route estimates without Google calls and stays stable across polls', async () => {
      const active = [{
        id: 'aaaaaaaa-0000-0000-0000-000000000011', order_status: 'ready', rider_id: VALID_RIDER_ID,
        restaurant_id: 'rest-1', batch_id: null, lat: 24.793, lng: 85.02, distance_km: 1.0,
        duration_seconds: 180, prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
        rider_earning: 30, rider_peak_pay: 0, rapido_booked_at: null,
        pickup_otp_verified_at: null, rider_started_at: null, food_ready_at: null,
      }];
      const candidates = [{
        id: 'ffff0000-ffff-ffff-ffff-ffffffffffff', order_status: 'ready', rider_id: null,
        restaurant_id: 'rest-1', batch_id: null, lat: 24.793, lng: 85.025, distance_km: 1.5,
        duration_seconds: 240, prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
        rapido_booked_at: null, rider_peak_pay: 0,
      }];
      const rider = { is_online: true, current_location: { lat: 24.79, lng: 85.01 }, location_updated_at: new Date().toISOString() };
      const program = () => {
        mocks.mockFrom
          .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: rider, error: null }) }) }) })
          .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: active, error: null }) }) }) }) })
          .mockReturnValueOnce(mockCandidateQuery(candidates))
          .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) })
          .mockReturnValueOnce({ select: () => ({ in: () => Promise.resolve({ data: [], error: null }) }) });
      };

      program();
      const firstRes = await getOffersForRider('valid_token');
      expect(firstRes.success).toBe(true);
      expect(firstRes.secondOrderOffer).not.toBeNull();

      program();
      const secondRes = await getOffersForRider('valid_token');
      expect(secondRes.success).toBe(true);
      expect(secondRes.secondOrderOffer?.version).toBe(firstRes.secondOrderOffer?.version);
      expect(distanceMocks.getGoogleMapsRouteMatrixData).not.toHaveBeenCalled();
      expect(distanceMocks.getGoogleMapsTripRouteData).not.toHaveBeenCalled();
      expect(distanceMocks.getGoogleMapsRouteData).not.toHaveBeenCalled();
    });

    it('excludes candidates that are booked for Rapido', async () => {
      const candidates = [
        { id: '11110000-1111-1111-1111-111111111111', order_status: 'preparing', rider_id: null, rapido_booked_at: '2026-09-21T18:00:00Z', lat: 24.79, lng: 85.01, distance_km: 2, prep_deadline: null, created_at: new Date().toISOString() },
        { id: '22220000-2222-2222-2222-222222222222', order_status: 'preparing', rider_id: null, rapido_booked_at: null, lat: 24.79, lng: 85.02, distance_km: 2, prep_deadline: null, created_at: new Date().toISOString() },
      ];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(1);
      expect(result.data![0].id).toBe('22220000-2222-2222-2222-222222222222');
    });

    it('suppresses unassigned preparing parcels with pickup_issue_at until reconfirmed', async () => {
      const candidates = [
        {
          id: '33330000-3333-3333-3333-333333333333', order_status: 'preparing', rider_id: null,
          lat: 24.79, lng: 85.01, distance_km: 2, prep_deadline: null,
          created_at: new Date().toISOString(), pickup_issue_at: '2026-12-28T10:00:00.000Z',
        },
        {
          id: '44440000-4444-4444-4444-444444444444', order_status: 'preparing', rider_id: null,
          lat: 24.79, lng: 85.02, distance_km: 2, prep_deadline: null,
          created_at: new Date().toISOString(), pickup_issue_at: null,
        },
      ];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(1);
      expect(result.data![0].id).toBe('44440000-4444-4444-4444-444444444444');
    });

    it('excludes pickup-issue candidates from second-order offers', async () => {
      const active = [{
        id: 'aaaaaaaa-0000-0000-0000-000000000001', order_status: 'ready', rider_id: VALID_RIDER_ID,
        restaurant_id: 'rest-1', batch_id: null, lat: 24.793, lng: 85.02, distance_km: 1.0,
        duration_seconds: 180, prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
        rider_earning: 30, rider_peak_pay: 0, rapido_booked_at: null,
        pickup_otp_verified_at: null, rider_started_at: null, food_ready_at: null,
      }];
      const candidates = [{
        id: 'cccccccc-0000-0000-0000-000000000002', order_status: 'ready', rider_id: null,
        restaurant_id: 'rest-1', batch_id: null, lat: 24.793, lng: 85.025, distance_km: 1.5,
        duration_seconds: 240, prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
        rapido_booked_at: null, rider_peak_pay: 0, pickup_otp_verified_at: null, rider_started_at: null,
        pickup_issue_at: '2026-12-28T10:00:00.000Z',
      }];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true, current_location: { lat: 24.79, lng: 85.01 }, location_updated_at: new Date().toISOString() }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: active, error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toEqual([]);
      expect(result.secondOrderOffer).toBeNull();
    });

    it('selects and returns stored rider_earning on solo and batchable offers without breakdown fields', async () => {
      let selectedCols = '';
      const selectSpy = (data: unknown) => {
        const chain: { is: () => typeof chain; in: () => { order: () => Promise<{ data: unknown; error: null }> } } = {
          is: () => chain,
          in: () => ({ order: () => Promise.resolve({ data, error: null }) }),
        };
        return {
          select: (cols: string) => {
            selectedCols = cols;
            return chain;
          },
        };
      };

      const candidates = [
        {
          id: '33330000-3333-3333-3333-333333333333',
          order_status: 'ready',
          rider_id: null,
          restaurant_id: 'rest-1',
          batch_id: null,
          rider_peak_pay: 0,
          rapido_booked_at: null,
          lat: 24.793,
          lng: 85.025,
          distance_km: 4.0,
          duration_seconds: 500,
          prep_deadline: '2099-01-01T00:00:00.000Z',
          created_at: new Date().toISOString(),
          rapido_booked_at: null,
          rider_earning: 56,
          rider_base_pay: 48,
          rider_return_pay: 8,
          rider_peak_pay: 0,
        },
        {
          id: '44440000-4444-4444-4444-444444444444',
          order_status: 'preparing',
          rider_id: null,
          lat: 24.796,
          lng: 85.05,
          distance_km: 3.0,
          duration_seconds: 400,
          prep_deadline: '2099-01-01T00:00:00.000Z',
          created_at: new Date().toISOString(),
          rapido_booked_at: null,
          rider_earning: null,
        },
      ];

      // 0 active orders path
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(selectSpy(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const soloRes = await getOffersForRider('valid_token');

      expect(selectedCols).toContain('rider_earning');
      expect(soloRes.success).toBe(true);
      expect(soloRes.data).toHaveLength(2);
      expect(soloRes.data![0].rider_earning).toBe(56);
      expect(soloRes.data![0]).not.toHaveProperty('rider_base_pay');
      expect(soloRes.data![0]).not.toHaveProperty('rider_return_pay');
      expect(soloRes.data![0]).not.toHaveProperty('rider_peak_pay');
      // Released/legacy parcels with null stored earning project the solo payout
      // (default mock config 20/12, 3 km => 36) so offer display matches accept.
      expect(soloRes.data![1].rider_earning).toBe(36);

      // 1 active (second-order offer) path
      const active = [{
        id: 'aaaaaaaa-0000-0000-0000-000000000021',
        order_status: 'ready',
        rider_id: VALID_RIDER_ID,
        restaurant_id: 'rest-1',
        batch_id: null,
        lat: 24.793,
        lng: 85.02,
        distance_km: 3.0,
        duration_seconds: 500,
        prep_deadline: '2099-01-01T00:00:00.000Z',
        created_at: new Date().toISOString(),
        rider_earning: 56,
        rider_peak_pay: 0,
        pickup_otp_verified_at: null,
        rider_started_at: null,
        food_ready_at: null,
      }];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true, current_location: { lat: 24.79, lng: 85.01 }, location_updated_at: new Date().toISOString() }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: active, error: null }) }) }) }) })
        .mockReturnValueOnce(selectSpy([candidates[0]]))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) })
        .mockReturnValueOnce({ select: () => ({ in: () => Promise.resolve({ data: [], error: null }) }) });

      const batchRes = await getOffersForRider('valid_token');
      expect(batchRes.success).toBe(true);
      expect(batchRes.data).toEqual([]);
      expect(batchRes.secondOrderOffer?.currentEarning).toBe(56);
      expect(batchRes.secondOrderOffer?.candidateOrderId).toBe(candidates[0].id);
    });
  });

    it('batching off: idle rider still receives first-order offers', async () => {
      batchingMocks.isAutomaticBatchingEnabled.mockResolvedValue(false);
      const candidates = [
        { id: '77777777-7777-7777-7777-777777777777', order_status: 'ready', rider_id: null, lat: 24.79, lng: 85.01, distance_km: 2, prep_deadline: null, created_at: new Date().toISOString() },
      ];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: [], error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery(candidates))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toHaveLength(1);
      expect(result.secondOrderOffer ?? null).toBeNull();
      expect(batchingMocks.isAutomaticBatchingEnabled).toHaveBeenCalled();
    });

    it('batching off: one active ready order receives no offers and no second-order offer', async () => {
      batchingMocks.isAutomaticBatchingEnabled.mockResolvedValue(false);
      const active = [{
        id: 'aaaaaaaa-0000-0000-0000-000000000001', order_status: 'ready', rider_id: VALID_RIDER_ID,
        restaurant_id: 'rest-1', batch_id: null, lat: 24.793, lng: 85.02, distance_km: 1.0,
        duration_seconds: 180, prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
      }];
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true, current_location: { lat: 24.79, lng: 85.01 }, location_updated_at: new Date().toISOString() }, error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: active, error: null }) }) }) }) });

      const result = await getOffersForRider('valid_token');

      expect(result.success).toBe(true);
      expect(result.data).toEqual([]);
      expect(result.secondOrderOffer ?? null).toBeNull();
      expect(mocks.mockFrom).toHaveBeenCalledTimes(2);
    });

    it('reads the batching switch fresh on every poll', async () => {
      batchingMocks.isAutomaticBatchingEnabled.mockResolvedValueOnce(false);
      const active = [{
        id: 'aaaaaaaa-0000-0000-0000-000000000001', order_status: 'ready', rider_id: VALID_RIDER_ID,
        restaurant_id: 'rest-1', batch_id: null, lat: 24.793, lng: 85.02, distance_km: 1.0,
        duration_seconds: 180, prep_deadline: '2099-01-01T00:00:00.000Z', created_at: new Date().toISOString(),
      }];
      const program = () => {
        mocks.mockFrom
          .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: { is_online: true }, error: null }) }) }) })
          .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: active, error: null }) }) }) }) });
      };
      program();
      const off = await getOffersForRider('valid_token');
      expect(off.secondOrderOffer ?? null).toBeNull();
      expect(batchingMocks.isAutomaticBatchingEnabled).toHaveBeenCalledTimes(1);
      program();
      const on = await getOffersForRider('valid_token');
      expect(on.secondOrderOffer ?? null).toBeNull();
      expect(batchingMocks.isAutomaticBatchingEnabled).toHaveBeenCalledTimes(2);
    });

  // ─── acceptSecondOrderOffer ────────────────────────────────────
  describe('acceptSecondOrderOffer', () => {
    const ACTIVE_ID = 'aaaaaaaa-0000-0000-0000-000000000001';
    const CANDIDATE_ID = 'cccccccc-0000-0000-0000-000000000002';
    const FULL_PAYOUT_CONFIG = {
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: false,
      returnPayPerKm: 3,
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
    };
    const LOCATION_UPDATED_AT = new Date(Date.now() - 5000).toISOString();
    const riderRow = () => ({
      phone: '9999999999',
      is_online: true,
      is_active: true,
      outstanding_penalty_debt: 0,
      order_returns: [],
      current_location: { lat: 24.79, lng: 85.01 },
      location_updated_at: LOCATION_UPDATED_AT,
    });
    const activeRows = () => [{
      id: ACTIVE_ID, order_status: 'ready', rider_id: VALID_RIDER_ID,
      restaurant_id: 'rest-1', batch_id: null, lat: 24.793, lng: 85.02,
      distance_km: 1.0, duration_seconds: 180,
      prep_deadline: '2099-01-01T00:00:00.000Z',
      accepted_at: '2026-01-01T00:00:00.000Z',
      rider_accepted_at: '2026-01-01T00:01:00.000Z',
      created_at: '2026-01-01T00:00:00.000Z', eta_minutes: 30,
      rider_earning: 30, rider_peak_pay: 0, rapido_booked_at: null,
      pickup_otp_verified_at: null, rider_started_at: null, food_ready_at: null,
    }];
    const candidateRow = () => ({
      id: CANDIDATE_ID, order_status: 'ready', rider_id: null,
      restaurant_id: 'rest-1', batch_id: null, lat: 24.795, lng: 85.02,
      distance_km: 1.5, duration_seconds: 240,
      prep_deadline: '2099-01-01T00:00:00.000Z',
      accepted_at: null,
      created_at: '2026-01-01T00:00:00.000Z', eta_minutes: 30,
      rider_earning: null, rider_peak_pay: 0, rapido_booked_at: null,
      pickup_otp_verified_at: null, rider_started_at: null, food_ready_at: null,
    });

    const programGetOffers = () => {
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: riderRow(), error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: activeRows(), error: null }) }) }) }) })
        .mockReturnValueOnce(mockCandidateQuery([candidateRow()]))
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) })
        .mockReturnValueOnce({ select: () => ({ in: () => Promise.resolve({ data: [], error: null }) }) });
    };

    const programAccept = () => {
      mocks.mockFrom
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: riderRow(), error: null }) }) }) })
        .mockReturnValueOnce({
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: () => Promise.resolve({ data: null, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => ({ limit: () => Promise.resolve({ data: activeRows(), error: null }) }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: () => Promise.resolve({ data: candidateRow(), error: null }) }) }) })
        .mockReturnValueOnce({ select: () => ({ eq: () => Promise.resolve({ data: [], error: null }) }) })
        .mockReturnValueOnce({ select: () => ({ in: () => Promise.resolve({ data: [], error: null }) }) });
    };

    it('recomputes and sends the full quote snapshot to accept_second_order_batch_v2 without Google route calls', async () => {
      vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce(FULL_PAYOUT_CONFIG);
      vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce(FULL_PAYOUT_CONFIG);
      const dbNowIso = new Date().toISOString();
      mocks.mockRpc.mockImplementation(async (fn: string) => {
        if (fn === 'db_now') return { data: dbNowIso, error: null };
        if (fn === 'accept_second_order_batch_v2') {
          return {
            data: [{
              accepted: true,
              batch_id: 'batch-1',
              order_ids: [ACTIVE_ID, CANDIDATE_ID],
              stop_order: [ACTIVE_ID, CANDIDATE_ID],
              reason: 'accepted',
            }],
            error: null,
          };
        }
        return { error: null };
      });

      programGetOffers();
      const offerRes = await getOffersForRider('valid_token');
      expect(offerRes.secondOrderOffer).not.toBeNull();
      const offer = offerRes.secondOrderOffer!;

      programAccept();
      const accepted = await acceptSecondOrderOffer('valid_token', VALID_RIDER_ID, offer);
      expect(accepted.success, accepted.success ? '' : accepted.error).toBe(true);

      expect(mocks.mockRpc).toHaveBeenCalledWith(
        'accept_second_order_batch_v2',
        expect.objectContaining({
          p_rider_id: VALID_RIDER_ID,
          p_active_order_id: ACTIVE_ID,
          p_candidate_order_id: CANDIDATE_ID,
          p_first_order_id: offer.firstOrderId,
          p_second_order_id: offer.secondOrderId,
          p_first_base_pay: offer.firstStopPayout.basePay,
          p_second_base_pay: offer.secondStopPayout.basePay,
          p_expected_restaurant_id: 'rest-1',
          p_expected_active_status: 'ready',
          p_expected_active_distance_km: 1.0,
          p_expected_active_duration_seconds: 180,
          p_expected_active_rider_peak_pay: 0,
          p_expected_candidate_status: 'ready',
          p_expected_candidate_distance_km: 1.5,
          p_expected_candidate_duration_seconds: 240,
          p_expected_candidate_rider_peak_pay: 0,
          p_expected_base_flat_up_to_2_km: 20,
          p_expected_base_per_km_above_2: 12,
          p_expected_return_pay_enabled: false,
          p_expected_return_pay_per_km: 3,
          p_expected_peak_pay_enabled: false,
          p_expected_peak_pay_amount: 0,
        }),
      );
      expect(distanceMocks.getGoogleMapsRouteData).not.toHaveBeenCalled();
      expect(distanceMocks.getGoogleMapsTripRouteData).not.toHaveBeenCalled();
      expect(distanceMocks.getGoogleMapsRouteMatrixData).not.toHaveBeenCalled();
    });

    it('returns canonical stored payouts on an idempotent hold replay instead of echoed client values', async () => {
      vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce(FULL_PAYOUT_CONFIG);
      vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce(FULL_PAYOUT_CONFIG);
      programGetOffers();
      const offer = (await getOffersForRider('valid_token')).secondOrderOffer!;
      expect(offer).not.toBeNull();

      const existingHold = {
        id: 'hold-1',
        batch_id: 'batch-1',
        active_order_id: ACTIVE_ID,
        first_order_id: offer.firstOrderId,
        second_order_id: offer.secondOrderId,
        expires_at: '2099-01-01T00:05:00.000Z',
        outcome: 'succeeded',
        active_snapshot: { rider_earning: 30 },
      };
      const holdOrders = [
        {
          id: ACTIVE_ID,
          rider_base_pay: 20,
          rider_return_pay: 5,
          rider_peak_pay: 0,
          rider_earning: 25,
          distance_km: 1.0,
          created_at: '2026-01-01T00:00:00.000Z',
        },
        {
          id: CANDIDATE_ID,
          rider_base_pay: 18,
          rider_return_pay: 2,
          rider_peak_pay: 0,
          rider_earning: 20,
          distance_km: 1.5,
          created_at: '2026-01-01T00:00:00.000Z',
        },
      ];

      mocks.mockFrom
        .mockReturnValueOnce({
          select: () => ({
            eq: () => ({ single: () => Promise.resolve({ data: riderRow(), error: null }) }),
          }),
        })
        .mockReturnValueOnce({
          select: () => ({
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  order: () => ({
                    limit: () => ({
                      maybeSingle: () => Promise.resolve({ data: existingHold, error: null }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        })
        .mockReturnValueOnce({
          select: () => ({
            in: () => Promise.resolve({ data: holdOrders, error: null }),
          }),
        });

      const tampered = {
        ...offer,
        combinedPayout: 9999,
        currentEarning: 8888,
        additionalEarning: 7777,
        firstStopPayout: { ...offer.firstStopPayout, basePay: 444, total: 5555 },
        secondStopPayout: { ...offer.secondStopPayout, basePay: 333, total: 4444 },
      };
      const replay = await acceptSecondOrderOffer('valid_token', VALID_RIDER_ID, tampered);
      expect(replay.success, replay.success ? '' : replay.error).toBe(true);
      expect(replay.data).toMatchObject({
        batchId: 'batch-1',
        orderIds: [offer.firstOrderId, offer.secondOrderId],
        stopOrder: [offer.firstOrderId, offer.secondOrderId],
        combinedPayout: 45,
        currentEarning: 30,
        additionalEarning: 15,
        firstStopPayout: {
          orderId: offer.firstOrderId,
          basePay: offer.firstOrderId === ACTIVE_ID ? 20 : 18,
          returnPay: offer.firstOrderId === ACTIVE_ID ? 5 : 2,
          peakPay: 0,
          total: offer.firstOrderId === ACTIVE_ID ? 25 : 20,
        },
        secondStopPayout: {
          orderId: offer.secondOrderId,
          basePay: offer.secondOrderId === ACTIVE_ID ? 20 : 18,
          returnPay: offer.secondOrderId === ACTIVE_ID ? 5 : 2,
          peakPay: 0,
          total: offer.secondOrderId === ACTIVE_ID ? 25 : 20,
        },
        holdId: 'hold-1',
        holdExpiresAt: '2099-01-01T00:05:00.000Z',
        holdOutcome: 'succeeded',
      });
    });

    it('fast-fails with stale/refresh outcome when automatic batching is off', async () => {
      programGetOffers();
      const offer = (await getOffersForRider('valid_token')).secondOrderOffer!;
      expect(offer).not.toBeNull();

      batchingMocks.isAutomaticBatchingEnabled.mockResolvedValue(false);
      mocks.mockFrom.mockReset();
      mocks.mockRpc.mockReset();

      const result = await acceptSecondOrderOffer('valid_token', VALID_RIDER_ID, offer);
      expect(result.success).toBe(false);
      expect(result.code).toBe('STALE_OFFER');
      expect(result.reason).toBe('batching_disabled');
      expect(result.refresh).toBe(true);
      expect(result.error).toMatch(/no longer available/i);
      expect(mocks.mockFrom).not.toHaveBeenCalled();
      expect(mocks.mockRpc).not.toHaveBeenCalled();
    });

    it('maps the database batching_disabled refusal to stale/refresh instead of a generic conflict', async () => {
      vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce(FULL_PAYOUT_CONFIG);
      vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce(FULL_PAYOUT_CONFIG);
      const dbNowIso = new Date().toISOString();
      mocks.mockRpc.mockImplementation(async (fn: string) => {
        if (fn === 'db_now') return { data: dbNowIso, error: null };
        if (fn === 'accept_second_order_batch_v2') {
          return { data: [{ accepted: false, reason: 'batching_disabled' }], error: null };
        }
        return { error: null };
      });
      programGetOffers();
      const offer = (await getOffersForRider('valid_token')).secondOrderOffer!;
      expect(offer).not.toBeNull();

      programAccept();
      const result = await acceptSecondOrderOffer('valid_token', VALID_RIDER_ID, offer);

      expect(result.success).toBe(false);
      expect(result.code).toBe('STALE_OFFER');
      expect(result.reason).toBe('batching_disabled');
      expect(result.refresh).toBe(true);
      expect(result.error).toMatch(/no longer available/i);
    });

    it('rejects an invalid payload before touching the database', async () => {
      const result = await acceptSecondOrderOffer(
        'valid_token',
        VALID_RIDER_ID,
        { activeOrderId: 'not-a-uuid' } as unknown as never,
      );
      expect(result.success).toBe(false);
      expect(result.code).toBe('INVALID_REQUEST');
      expect(mocks.mockFrom).not.toHaveBeenCalled();
      expect(mocks.mockRpc).not.toHaveBeenCalled();
    });
  });

  // ─── rejectOffer ───────────────────────────────────────────────
  describe('rejectOffer', () => {
    it('stamps rejected_at from the DB clock so trip suppression stays consistent', async () => {
      const dbNowIso = '2030-01-01T00:00:00.000Z';
      mocks.mockRpc.mockResolvedValueOnce({ data: dbNowIso, error: null });
      let upsertPayload: Record<string, unknown> | null = null;
      mocks.mockFrom
        .mockReturnValueOnce({
          upsert: (payload: Record<string, unknown>) => {
            upsertPayload = payload;
            return Promise.resolve({ error: null });
          },
        })
        .mockReturnValueOnce({ delete: () => ({ lt: () => Promise.resolve({ error: null }) }) });

      const result = await rejectOffer('valid_token', VALID_ORDER_ID);

      expect(result.success).toBe(true);
      expect(upsertPayload).toMatchObject({ rejected_at: dbNowIso });
    });

    it('should upsert rejection and delete old rows on valid input', async () => {
      mocks.mockFrom
        .mockReturnValueOnce({ upsert: () => Promise.resolve({ error: null }) })
        .mockReturnValueOnce({ delete: () => ({ lt: () => Promise.resolve({ error: null }) }) });

      const result = await rejectOffer('valid_token', VALID_ORDER_ID);

      expect(result.success).toBe(true);
      expect(mocks.mockFrom).toHaveBeenCalledWith('rider_offer_rejections');
    });

    it('should return { success: false } on invalid token', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Invalid session' });

      const result = await rejectOffer('bad_token', VALID_ORDER_ID);

      expect(result.success).toBe(false);
    });

    it('should return { success: false } on invalid orderId UUID', async () => {
      const result = await rejectOffer('valid_token', 'not-a-uuid');

      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid order ID');
      expect(mocks.mockFrom).not.toHaveBeenCalledWith('rider_offer_rejections');
    });

    it('should return error when upsert fails', async () => {
      mocks.mockFrom.mockReturnValueOnce({ upsert: () => Promise.resolve({ error: { message: 'upsert failed' } }) });

      const result = await rejectOffer('valid_token', VALID_ORDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('upsert failed');
    });

    it('should still succeed when delete old rows fails (best-effort)', async () => {
      mocks.mockFrom
        .mockReturnValueOnce({ upsert: () => Promise.resolve({ error: null }) })
        .mockReturnValueOnce({ delete: () => ({ lt: () => Promise.reject(new Error('delete failed')) }) });

      const result = await rejectOffer('valid_token', VALID_ORDER_ID);

      expect(result.success).toBe(true);
    });
  });

  // ─── getRider24HHistory ───────────────────────────────────────────
  describe('getRider24HHistory', () => {
    it('should reject when rider session is invalid', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

      const result = await getRider24HHistory('valid_token', VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized');
    });

    it('should reject when rider session ID does not match riderId param', async () => {
      mocks.mockVerifyRiderToken.mockResolvedValueOnce({
        success: true,
        session: { id: 'different-rider-id', name: 'Other', phone: '1111111111' },
      });

      const result = await getRider24HHistory('valid_token', VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Unauthorized: rider session does not match');
    });

    it('should reject invalid UUID', async () => {
      const result = await getRider24HHistory('valid_token', 'bad-id');
      expect(result.success).toBe(false);
      expect(result.error).toBe('Invalid rider ID');
    });

    it('should fetch delivered orders from last 24 hours', async () => {
      const mockOrders = [
        { id: 'order-1', friendly_id: 'F1', customer_name: 'John', delivery_address: 'Addr 1', distance_km: 1.5, rider_earning: 41, delivered_at: new Date().toISOString() }
      ];
      mocks.mockLimit.mockResolvedValueOnce({ data: mockOrders, error: null });

      const result = await getRider24HHistory('valid_token', VALID_RIDER_ID);

      expect(result.success).toBe(true);
      expect(result.data).toEqual(mockOrders);
    });

    it('should return error on query failure', async () => {
      mocks.mockLimit.mockResolvedValueOnce({ data: null, error: { message: 'Database error' } });

      const result = await getRider24HHistory('valid_token', VALID_RIDER_ID);

      expect(result.success).toBe(false);
      expect(result.error).toBe('Database error');
    });

    it('times out a hung history read instead of blocking the tab', async () => {
      mocks.mockLimit.mockReturnValueOnce(new Promise(() => {}));

      vi.useFakeTimers();
      try {
        const pending = getRider24HHistory('valid_token', VALID_RIDER_ID);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(6_000);
        const result = await pending;

        expect(result.success).toBe(false);
        expect(result.error).toBe('History request timed out');
        expect(result.data).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});

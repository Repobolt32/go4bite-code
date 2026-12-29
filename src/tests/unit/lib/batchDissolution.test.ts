import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockFrom: vi.fn(),
  mockRpc: vi.fn(),
  mockGetResto: vi.fn(),
  mockRoute: vi.fn(),
  mockPayoutConfig: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.mockFrom, rpc: mocks.mockRpc },
}));

vi.mock('@/lib/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/restoLocation', () => ({
  getRestoCoordinatesFromDb: mocks.mockGetResto,
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: mocks.mockRoute,
}));

vi.mock('@/lib/tripRouteCache', () => ({
  fetchLegRouteCached: (_key: string, call: () => Promise<unknown>) => call(),
  legRouteKey: () => 'test-key',
}));

vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: mocks.mockPayoutConfig,
}));

import { dissolveBatchForOrder, soloMetrics } from '@/lib/batchDissolution';
import { estimateRoadRoute } from '@/lib/batch';

const ORDER_ID = '11111111-2222-3333-4444-555555555555';
const SURVIVOR_ID = '66666666-7777-8888-9999-aaaaaaaaaaaa';
const BATCH_ID = 'batch-1';

function member(overrides: Record<string, unknown>) {
  return {
    id: SURVIVOR_ID,
    order_status: 'ready',
    distance_km: null,
    lat: 24.8,
    lng: 85.02,
    ...overrides,
  };
}

function arrangeMembers(data: unknown[], error: unknown = null) {
  mocks.mockFrom.mockReturnValue({
    select: () => ({ eq: () => Promise.resolve({ data, error }) }),
  });
}

const EMPTY_SURVIVOR_SNAPSHOT = {
  p_expected_survivor_id: null,
  p_expected_survivor_status: null,
  p_expected_survivor_distance_km: null,
  p_expected_survivor_duration_seconds: null,
  p_expected_survivor_lat: null,
  p_expected_survivor_lng: null,
  p_expected_survivor_prep_deadline: null,
  p_expected_survivor_eta_minutes: null,
  p_expected_survivor_rider_earning: null,
  p_expected_survivor_rider_base_pay: null,
  p_expected_survivor_rider_return_pay: null,
  p_expected_survivor_rider_peak_pay: null,
};

const EMPTY_PAYOUT_SNAPSHOT = {
  p_expected_base_flat_up_to_2_km: null,
  p_expected_base_per_km_above_2: null,
  p_expected_return_pay_enabled: null,
  p_expected_return_pay_per_km: null,
  p_expected_peak_pay_enabled: null,
  p_expected_peak_pay_start: null,
  p_expected_peak_pay_end: null,
  p_expected_peak_pay_amount: null,
};

function expectCleanup(args: {
  earning: number | null;
  basePay: number | null;
  returnPay: number | null;
  duration: number | null;
  eta: number | null;
  survivor?: {
    status?: string;
    distance: number | null;
    lat?: number;
    lng?: number;
    peak?: number | null;
  };
  payout?: Record<string, unknown>;
}) {
  const survivorSnapshot = args.survivor
    ? {
        ...EMPTY_SURVIVOR_SNAPSHOT,
        p_expected_survivor_id: SURVIVOR_ID,
        p_expected_survivor_status: args.survivor.status ?? 'ready',
        p_expected_survivor_distance_km: args.survivor.distance,
        p_expected_survivor_lat: args.survivor.lat ?? 24.8,
        p_expected_survivor_lng: args.survivor.lng ?? 85.02,
        p_expected_survivor_rider_peak_pay: args.survivor.peak ?? null,
      }
    : EMPTY_SURVIVOR_SNAPSHOT;
  const payoutSnapshot = args.survivor
    ? {
        p_expected_base_flat_up_to_2_km: 20,
        p_expected_base_per_km_above_2: 12,
        p_expected_return_pay_enabled: false,
        p_expected_return_pay_per_km: 3,
        p_expected_peak_pay_enabled: false,
        p_expected_peak_pay_start: null,
        p_expected_peak_pay_end: null,
        p_expected_peak_pay_amount: 0,
        ...args.payout,
      }
    : EMPTY_PAYOUT_SNAPSHOT;
  expect(mocks.mockRpc).toHaveBeenCalledWith('cancel_order_batch_cleanup_v2', {
    p_order_id: ORDER_ID,
    p_survivor_earning: args.earning,
    p_survivor_base_pay: args.basePay,
    p_survivor_return_pay: args.returnPay,
    p_survivor_duration_seconds: args.duration,
    p_survivor_eta_minutes: args.eta,
    ...survivorSnapshot,
    ...payoutSnapshot,
  });
}

describe('dissolveBatchForOrder', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockGetResto.mockResolvedValue({ lat: 24.79, lng: 85.01 });
    mocks.mockRoute.mockResolvedValue({ distanceKm: 3, durationSeconds: 600, polyline: null });
    mocks.mockPayoutConfig.mockResolvedValue({
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: false,
      returnPayPerKm: 3,
    });
    mocks.mockRpc.mockResolvedValue({
      data: [
        {
          ok: true,
          reason: 'separated',
          survivor_order_id: SURVIVOR_ID,
          batch_deleted: true,
        },
      ],
      error: null,
    });
  });

  it('restores solo pay, duration and ETA on the surviving stop', async () => {
    arrangeMembers([
      member({ id: ORDER_ID, order_status: 'cancelled', distance_km: 2.2 }),
      member({ distance_km: 5, lat: 24.81, lng: 85.03 }),
    ]);

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result).toEqual({ success: true });
    expectCleanup({
      earning: 60,
      basePay: 60,
      returnPay: 0,
      duration: 600,
      eta: 10,
      survivor: { distance: 5, lat: 24.81, lng: 85.03 },
    });
  });

  it('restores solo base pay and return pay on the surviving stop when return pay is enabled', async () => {
    mocks.mockPayoutConfig.mockResolvedValue({
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: true,
      returnPayPerKm: 3,
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
    });
    arrangeMembers([
      member({ id: ORDER_ID, order_status: 'cancelled', distance_km: 3.3 }),
      member({ distance_km: 1.5, lat: 24.81, lng: 85.03, rider_peak_pay: 15 }),
    ]);

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result).toEqual({ success: true });
    // base 20 + return 5 + frozen peak 15 = 40 (even when current peak pay config is off)
    expectCleanup({
      earning: 40,
      basePay: 20,
      returnPay: 5,
      duration: 600,
      eta: 10,
      survivor: { distance: 1.5, lat: 24.81, lng: 85.03, peak: 15 },
      payout: { p_expected_return_pay_enabled: true },
    });
  });

  it('prices the survivor from the rider payout config and frozen peak, never the customer delivery charge', async () => {
    mocks.mockPayoutConfig.mockResolvedValue({
      flatUpTo2Km: 30,
      perKmAbove2: 20,
      returnPayEnabled: true,
      returnPayPerKm: 4,
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
    });
    arrangeMembers([
      member({ id: ORDER_ID, order_status: 'cancelled', distance_km: 3.3, delivery_fee: 10 }),
      member({ distance_km: 5, lat: 24.81, lng: 85.03, delivery_fee: 10, rider_peak_pay: 15 }),
    ]);

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result).toEqual({ success: true });
    // Rider config 30/20 + return 4/km + frozen peak 15:
    // base 5 * 20 = 100, return round(5 * 4) = 20, peak 15 => 135.
    expectCleanup({
      earning: 135,
      basePay: 100,
      returnPay: 20,
      duration: 600,
      eta: 10,
      survivor: { distance: 5, lat: 24.81, lng: 85.03, peak: 15 },
      payout: {
        p_expected_base_flat_up_to_2_km: 30,
        p_expected_base_per_km_above_2: 20,
        p_expected_return_pay_enabled: true,
        p_expected_return_pay_per_km: 4,
      },
    });
  });

  it('falls back to the road estimate when the route is unavailable', async () => {
    mocks.mockRoute.mockResolvedValue(null);
    arrangeMembers([
      member({ id: ORDER_ID, order_status: 'cancelled' }),
      member({ distance_km: 1.5, lat: 24.8, lng: 85.02 }),
    ]);
    const estimate = estimateRoadRoute({ lat: 24.79, lng: 85.01 }, { lat: 24.8, lng: 85.02 });

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result).toEqual({ success: true });
    expectCleanup({
      earning: 20,
      basePay: 20,
      returnPay: 0,
      duration: Math.round(estimate.durationSeconds),
      eta: Math.ceil(Math.round(estimate.durationSeconds) / 60),
      survivor: { distance: 1.5, lat: 24.8, lng: 85.02 },
    });
  });

  it('treats a legacy null rider_peak_pay as zero even when peak pay settings are enabled', async () => {
    mocks.mockPayoutConfig.mockResolvedValue({
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: true,
      returnPayPerKm: 3,
      peakPayEnabled: true,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 50,
    });

    const solo = await soloMetrics({
      id: SURVIVOR_ID,
      order_status: 'ready',
      distance_km: 2,
      lat: 24.8,
      lng: 85.02,
      rider_peak_pay: null,
    });

    // Base 20 + return 2 km * 3 = 6, legacy null peak contributes 0 (not current 50).
    expect(solo).toEqual({
      earning: 26,
      basePay: 20,
      returnPay: 6,
      durationSeconds: 600,
      etaMinutes: 10,
    });
  });

  it('restores the solo payout of a collected out-for-delivery survivor after a post-pickup cancellation', async () => {
    arrangeMembers([
      member({ id: ORDER_ID, order_status: 'cancelled' }),
      member({ order_status: 'out_for_delivery', distance_km: 2 }),
    ]);

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result).toEqual({ success: true });
    expectCleanup({
      earning: 20,
      basePay: 20,
      returnPay: 0,
      duration: 600,
      eta: 10,
      survivor: { status: 'out_for_delivery', distance: 2 },
    });
  });

  it('does not reprice a delivered sibling when the other member is cancelled', async () => {
    arrangeMembers([
      member({ id: ORDER_ID, order_status: 'cancelled' }),
      member({ order_status: 'delivered', distance_km: 2 }),
    ]);

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result).toEqual({ success: true });
    expectCleanup({
      earning: null,
      basePay: null,
      returnPay: null,
      duration: null,
      eta: null,
    });
    expect(mocks.mockRoute).not.toHaveBeenCalled();
  });

  it('is a no-op when the batch has no members (already dissolved)', async () => {
    arrangeMembers([]);

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result).toEqual({ success: true });
    expect(mocks.mockRpc).not.toHaveBeenCalled();
  });

  it('dissolves with null solo metrics when both stops are cancelled', async () => {
    arrangeMembers([
      member({ id: ORDER_ID, order_status: 'cancelled' }),
      member({ order_status: 'cancelled' }),
    ]);

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result).toEqual({ success: true });
    expectCleanup({
      earning: null,
      basePay: null,
      returnPay: null,
      duration: null,
      eta: null,
    });
  });

  it('treats an already-separated outcome as an idempotent success', async () => {
    arrangeMembers([
      member({ id: ORDER_ID, order_status: 'cancelled' }),
      member({ order_status: 'ready', distance_km: 2 }),
    ]);
    mocks.mockRpc.mockResolvedValue({
      data: [
        {
          ok: true,
          reason: 'already_separated',
          survivor_order_id: null,
          batch_deleted: false,
        },
      ],
      error: null,
    });

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result).toEqual({ success: true });
  });

  it('maps an RPC refusal to a human error and keeps the raw reason out of it', async () => {
    arrangeMembers([
      member({ id: ORDER_ID, order_status: 'cancelled' }),
      member({ order_status: 'ready', distance_km: 2 }),
    ]);
    mocks.mockRpc.mockResolvedValue({
      data: [
        {
          ok: false,
          reason: 'invalid_state',
          survivor_order_id: null,
          batch_deleted: false,
        },
      ],
      error: null,
    });

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.error).not.toMatch(/invalid_state/);
  });

  it('maps an RPC failure to a human error and keeps the raw text out of it', async () => {
    arrangeMembers([
      member({ id: ORDER_ID, order_status: 'cancelled' }),
      member({ order_status: 'ready', distance_km: 2 }),
    ]);
    mocks.mockRpc.mockResolvedValue({
      error: { message: 'cancel_order_batch_cleanup_v2: connection reset' },
    });

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result.success).toBe(false);
    expect(result.error).toBeTruthy();
    expect(result.error).not.toMatch(/cancel_order_batch_cleanup_v2|connection reset/);
  });

  it('maps a member-lookup failure to a human error', async () => {
    arrangeMembers(null, { message: 'connection reset' });

    const result = await dissolveBatchForOrder(ORDER_ID, BATCH_ID);

    expect(result.success).toBe(false);
    expect(result.error).not.toMatch(/connection reset/);
    expect(mocks.mockRpc).not.toHaveBeenCalled();
  });
});

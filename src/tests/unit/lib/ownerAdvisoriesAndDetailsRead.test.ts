// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  getRiderPayoutConfig: vi.fn(),
  mintPickupCode: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.from },
}));

vi.mock('@/lib/validation', () => ({
  getRestoCoordinates: vi.fn(() => ({ lat: 24.79, lng: 85.01 })),
  isValidUUID: (id: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
}));

vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: mocks.getRiderPayoutConfig,
}));

vi.mock('@/lib/pickupCode', () => ({
  mintPickupCode: mocks.mintPickupCode,
}));

import {
  readBatchRecommendations,
  readLostBatchAlerts,
  readPendingReturnOrderIds,
} from '@/lib/ownerAdvisoriesRead';
import {
  readOrderPickupCode,
  readRiderInfoById,
} from '@/lib/ownerOrderDetailsRead';
import { encryptPickupOtp } from '@/lib/pickupOtp';

const ORDER_A = '11111111-2222-4333-8444-555555555555';
const ORDER_B = '22222222-3333-4444-8555-666666666666';
const RIDER_1 = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('ownerAdvisoriesRead & ownerOrderDetailsRead', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.PICKUP_OTP_SECRET = 'test_pickup_otp_secret_32_bytes_long!';
    mocks.getRiderPayoutConfig.mockResolvedValue({ flatUpTo2Km: 20, perKmAbove2: 12 });
  });

  it('readBatchRecommendations delegates gating to the provided gateFn', async () => {
    const candidateRow = {
      id: ORDER_B,
      order_status: 'ready',
      rider_id: null,
      batch_id: null,
      lat: 24.806,
      lng: 85.026,
      distance_km: 2.2,
      duration_seconds: 480,
      prep_deadline: '2099-01-01T00:00:00.000Z',
      rider_accepted_at: null,
      food_ready_at: null,
    };
    const anchorRow = {
      id: ORDER_A,
      order_status: 'ready',
      rider_id: RIDER_1,
      batch_id: null,
      lat: 24.8,
      lng: 85.02,
      distance_km: 1.5,
      duration_seconds: 300,
      prep_deadline: '2099-01-01T00:00:00.000Z',
      rider_accepted_at: '2026-05-31T10:00:00.000Z',
      food_ready_at: null,
    };

    let orderQueryCount = 0;
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') {
        orderQueryCount += 1;
        if (orderQueryCount === 1) {
          return {
            select: () => ({
              eq: () => ({
                is: () => ({
                  is: () => ({
                    is: () => ({
                      is: () => Promise.resolve({ data: [candidateRow], error: null }),
                    }),
                  }),
                }),
              }),
            }),
          };
        }
        if (orderQueryCount === 2) {
          return {
            select: () => ({
              in: () => ({
                not: () => ({
                  is: () => ({
                    is: () => Promise.resolve({ data: [anchorRow], error: null }),
                  }),
                }),
              }),
            }),
          };
        }
        return {
          select: () => ({
            in: () => ({
              not: () => Promise.resolve({ data: [{ rider_id: RIDER_1 }], error: null }),
            }),
          }),
        };
      }
      if (table === 'riders') {
        return {
          select: () => ({
            in: () =>
              Promise.resolve({
                data: [{ id: RIDER_1, name: 'Rider One', current_location: null, is_online: true, is_active: true }],
                error: null,
              }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const gateFn = vi.fn().mockResolvedValue(
      new Map([
        [
          `${ORDER_A}:${ORDER_B}`,
          { feasible: true, tripKm: 3.456, distA: 1.5, distB: 2.2 },
        ],
      ]),
    );

    const res = await readBatchRecommendations(gateFn as never);
    expect(gateFn).toHaveBeenCalledTimes(1);
    expect(res).toEqual({
      success: true,
      data: [
        {
          kind: 'combine',
          orderBId: ORDER_B,
          riderId: RIDER_1,
          riderName: 'Rider One',
          orderAId: ORDER_A,
          tripKm: 3.46,
        },
      ],
    });
  });

  it('readLostBatchAlerts delegates gating to the provided gateFn', async () => {
    const rowA = {
      id: ORDER_A,
      order_status: 'preparing',
      rider_id: RIDER_1,
      batch_id: null,
      lat: 24.8,
      lng: 85.02,
      distance_km: 1.5,
      duration_seconds: 240,
      prep_deadline: null,
      rider_accepted_at: '2026-05-31T10:00:00.000Z',
      food_ready_at: null,
    };
    const rowB = {
      id: ORDER_B,
      order_status: 'ready',
      rider_id: RIDER_1,
      batch_id: null,
      lat: 24.806,
      lng: 85.026,
      distance_km: 2.2,
      duration_seconds: 300,
      prep_deadline: '2099-01-01T00:00:00.000Z',
      rider_accepted_at: null,
      food_ready_at: null,
    };

    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') {
        return {
          select: () => ({
            in: () => ({
              not: () => ({
                is: () => ({
                  is: () => ({
                    is: () => Promise.resolve({ data: [rowA, rowB], error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'riders') {
        return {
          select: () => ({
            in: () =>
              Promise.resolve({
                data: [{ id: RIDER_1, name: 'Rider One', is_active: true, is_online: true }],
                error: null,
              }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const gateFn = vi.fn().mockResolvedValue(
      new Map([
        [
          `${ORDER_A}:${ORDER_B}`,
          { feasible: true, tripKm: 2.4, distA: 1.5, distB: 2.2 },
        ],
      ]),
    );

    const res = await readLostBatchAlerts(gateFn as never);
    expect(gateFn).toHaveBeenCalledTimes(1);
    expect(res.success).toBe(true);
    expect(res.data).toHaveLength(1);
    expect(res.data![0]).toMatchObject({
      kind: 'merge',
      riderId: RIDER_1,
      riderName: 'Rider One',
      orderAId: ORDER_A,
      orderBId: ORDER_B,
      tripKm: 2.4,
    });
  });

  it('readLostBatchAlerts includes solo return pay in soloA/soloB and last-stop return pay in tripEarning (respecting firstIsA=false)', async () => {
    mocks.getRiderPayoutConfig.mockResolvedValueOnce({
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: true,
      returnPayPerKm: 3,
    });
    const rowA = {
      id: ORDER_A,
      order_status: 'preparing',
      rider_id: RIDER_1,
      batch_id: null,
      lat: 24.85,
      lng: 85.07,
      distance_km: 3.3,
      duration_seconds: 480,
      prep_deadline: null,
      rider_accepted_at: '2026-05-31T10:00:00.000Z',
      food_ready_at: null,
    };
    const rowB = {
      id: ORDER_B,
      order_status: 'ready',
      rider_id: RIDER_1,
      batch_id: null,
      lat: 24.791,
      lng: 85.012,
      distance_km: 1.5,
      duration_seconds: 240,
      prep_deadline: '2099-01-01T00:00:00.000Z',
      rider_accepted_at: null,
      food_ready_at: null,
    };

    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') {
        return {
          select: () => ({
            in: () => ({
              not: () => ({
                is: () => ({
                  is: () => ({
                    is: () => Promise.resolve({ data: [rowA, rowB], error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'riders') {
        return {
          select: () => ({
            in: () =>
              Promise.resolve({
                data: [{ id: RIDER_1, name: 'Rider One', is_active: true, is_online: true }],
                error: null,
              }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const gateFn = vi.fn().mockResolvedValue(
      new Map([
        [
          `${ORDER_A}:${ORDER_B}`,
          { feasible: true, firstIsA: false, tripKm: 3.6, distA: 3.3, distB: 1.5 },
        ],
      ]),
    );

    const res = await readLostBatchAlerts(gateFn as never);
    expect(res.success).toBe(true);
    // Solo A (3.3 km): base 40 + return 10 = 50; Solo B (1.5 km): base 20 + return 5 = 25
    // Trip (B stop 1 -> A stop 2): base(B)=20 + base(A)=40 + return(A)=10 = 70
    expect(res.data).toEqual([
      expect.objectContaining({
        orderAId: ORDER_A,
        orderBId: ORDER_B,
        soloA: 50,
        soloB: 25,
        tripEarning: 70,
      }),
    ]);
  });

  it('readLostBatchAlerts prices solo and trip amounts from a non-default rider payout config plus frozen peak, never customer delivery fees', async () => {
    mocks.getRiderPayoutConfig.mockResolvedValueOnce({
      flatUpTo2Km: 30,
      perKmAbove2: 20,
      returnPayEnabled: true,
      returnPayPerKm: 4,
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
    });
    const rowA = {
      id: ORDER_A,
      order_status: 'preparing',
      rider_id: RIDER_1,
      batch_id: null,
      lat: 24.85,
      lng: 85.07,
      distance_km: 3.3,
      duration_seconds: 480,
      delivery_fee: 0,
      rider_peak_pay: 15,
      prep_deadline: null,
      rider_accepted_at: '2026-05-31T10:00:00.000Z',
      food_ready_at: null,
    };
    const rowB = {
      id: ORDER_B,
      order_status: 'ready',
      rider_id: RIDER_1,
      batch_id: null,
      lat: 24.791,
      lng: 85.012,
      distance_km: 1.5,
      duration_seconds: 240,
      delivery_fee: 10,
      rider_peak_pay: 20,
      prep_deadline: '2099-01-01T00:00:00.000Z',
      rider_accepted_at: null,
      food_ready_at: null,
    };

    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') {
        return {
          select: () => ({
            in: () => ({
              not: () => ({
                is: () => ({
                  is: () => ({
                    is: () => Promise.resolve({ data: [rowA, rowB], error: null }),
                  }),
                }),
              }),
            }),
          }),
        };
      }
      if (table === 'riders') {
        return {
          select: () => ({
            in: () =>
              Promise.resolve({
                data: [{ id: RIDER_1, name: 'Rider One', is_active: true, is_online: true }],
                error: null,
              }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const gateFn = vi.fn().mockResolvedValue(
      new Map([
        [
          `${ORDER_A}:${ORDER_B}`,
          { feasible: true, firstIsA: false, tripKm: 3.6, distA: 3.3, distB: 1.5 },
        ],
      ]),
    );

    const res = await readLostBatchAlerts(gateFn as never);
    expect(res.success).toBe(true);
    // Solo A (3.3 km): base 66 + return 13 + peak 15 = 94.
    // Solo B (1.5 km): base 30 + return 6 + peak 20 = 56.
    // Trip (B stop 1 -> A stop 2): (30 + 20) + (66 + 13 + 15) = 144.
    expect(res.data).toEqual([
      expect.objectContaining({
        orderAId: ORDER_A,
        orderBId: ORDER_B,
        soloA: 94,
        soloB: 56,
        tripEarning: 144,
      }),
    ]);
  });

  it('readPendingReturnOrderIds returns pending order ids', async () => {
    mocks.from.mockReturnValue({
      select: () => ({
        eq: () => Promise.resolve({ data: [{ order_id: ORDER_A }], error: null }),
      }),
    });

    const res = await readPendingReturnOrderIds();
    expect(res).toEqual({ success: true, data: [ORDER_A] });
  });

  it('readOrderPickupCode validates UUID and decrypts active pickup code', async () => {
    expect(await readOrderPickupCode('bad-id')).toEqual({
      success: false,
      error: 'Invalid order ID',
    });

    const enc = encryptPickupOtp('4821');
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') {
        return {
          select: () => ({
            eq: () => ({
              single: () =>
                Promise.resolve({
                  data: { order_status: 'ready', restaurant_id: 'r-1' },
                  error: null,
                }),
            }),
          }),
        };
      }
      if (table === 'order_pickup_codes') {
        return {
          select: () => ({
            eq: () => ({
              maybeSingle: () =>
                Promise.resolve({
                  data: { code_enc: enc, closed_at: null },
                  error: null,
                }),
            }),
          }),
        };
      }
      throw new Error(`Unexpected table ${table}`);
    });

    const res = await readOrderPickupCode(ORDER_A);
    expect(res).toEqual({ success: true, data: { code: '4821' } });
  });

  it('readRiderInfoById validates UUID and returns rider info or null', async () => {
    expect(await readRiderInfoById('not-a-uuid')).toBeNull();
    expect(mocks.from).not.toHaveBeenCalled();

    mocks.from.mockReturnValue({
      select: () => ({
        eq: () => ({
          single: () =>
            Promise.resolve({
              data: { name: 'Asha', phone: '9876543210', is_online: true },
              error: null,
            }),
        }),
      }),
    });

    const info = await readRiderInfoById(RIDER_1);
    expect(info).toEqual({ name: 'Asha', phone: '9876543210', is_online: true });
  });
});

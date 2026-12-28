import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { OrderInput } from '@/app/actions/orderActions';

const mocks = vi.hoisted(() => ({
  mockFrom: vi.fn(),
  mockRpc: vi.fn(),
  mockRoute: vi.fn(),
  mockPayoutConfig: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    from: mocks.mockFrom,
    rpc: mocks.mockRpc,
  },
}));

vi.mock('@/lib/auth', () => ({
  verifyCustomerSession: vi.fn().mockResolvedValue({ success: false }),
  signCustomerSession: vi.fn().mockResolvedValue('signed-customer-jwt'),
  verifyAdminSession: vi.fn().mockResolvedValue({ success: false }),
  verifyRiderSession: vi.fn().mockResolvedValue({ success: true, session: { id: '22222222-2222-4222-8222-222222222222' } }),
  verifyRiderToken: vi.fn().mockResolvedValue({ success: true, session: { id: '22222222-2222-4222-8222-222222222222' } }),
}));

vi.mock('@/lib/razorpayCredentials', () => ({
  PaymentTenantError: class PaymentTenantError extends Error {},
  getDeploymentTenantId: vi.fn().mockResolvedValue('11111111-1111-4111-8111-111111111111'),
  resolveRazorpayCredentials: vi.fn(),
}));

vi.mock('@/lib/license', () => ({
  getLicenseState: vi.fn().mockResolvedValue('active'),
}));

vi.mock('@/lib/rateLimit', () => ({
  rateLimit: vi.fn(() => ({ allowed: true, remaining: 9 })),
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: mocks.mockRoute,
  getGoogleMapsRouteDataForAddress: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/restoLocation', () => ({
  getRestoCoordinatesFromDb: vi.fn().mockResolvedValue({ lat: 24.8, lng: 85.0 }),
}));

vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: mocks.mockPayoutConfig,
}));

vi.mock('@/lib/refundExecution', () => ({
  executeRefund: vi.fn().mockResolvedValue({ success: true }),
  loadRazorpayClient: vi.fn(),
}));

vi.mock('@/lib/otpIssuer', () => ({
  ensureReturnOtp: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/lib/orderSettings', () => ({
  loadCancellationFee: vi.fn().mockResolvedValue(0),
}));

vi.mock('@/lib/pickupCode', () => ({
  closePickupCode: vi.fn().mockResolvedValue({ success: true }),
  mintPickupCode: vi.fn().mockResolvedValue({ success: true }),
}));

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn().mockResolvedValue(undefined),
  scheduleRiderOrderPush: vi.fn(),
}));

vi.mock('@/lib/validation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/validation')>();
  return {
    ...actual,
    isWithinOperatingHours: vi.fn(() => true),
    getRestoCoordinates: () => ({ lat: 24.8, lng: 85.0 }),
  };
});

vi.mock('next/headers', () => ({
  headers: vi.fn().mockResolvedValue(new Headers()),
  cookies: vi.fn().mockResolvedValue({ set: vi.fn(), get: vi.fn(), delete: vi.fn() }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  revalidateTag: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
}));

import { createOrder, cancelOrder } from '@/app/actions/orderActions';
import { updateOrderStatus } from '@/app/actions/adminActions';
import { acceptOrder, markOrderAsDeliveredRider } from '@/app/actions/riderActions.server';
import { ownerConfirmDelivery } from '@/app/actions/ownerActions';
import { verifyAdminSession, verifyCustomerSession } from '@/lib/auth';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';

const ITEM_ID = '33333333-3333-4333-8333-333333333333';
const ORDER_ID = '44444444-4444-4444-8444-444444444444';
const RIDER_ID = '22222222-2222-4222-8222-222222222222';

const BASE_INPUT: OrderInput = {
  customer_name: 'Asha',
  customer_phone: '9876543210',
  delivery_address: '42 Garden Road, Test City',
  items: [{ id: ITEM_ID, name: 'Paneer Bowl', price: 200, quantity: 2 }],
  total_amount: 440,
  payment_method: 'cod',
  lat: 24.83,
  lng: 85.01,
};

function setupOrderDb(opts: {
  flat: number;
  rate: number;
  riderFlat?: number;
  riderRate?: number;
  returnPayEnabled: boolean;
  returnPayPerKm: number;
  peakPayEnabled?: boolean;
  peakPayStart?: string | null;
  peakPayEnd?: string | null;
  peakPayAmount?: number;
  offers?: Array<{ id: string; type: string; config: Record<string, unknown>; active: boolean }>;
}) {
  mocks.mockFrom.mockImplementation((table: string) => {
    if (table === 'menu_items') {
      return {
        select: () => ({
          eq: () => ({
            in: async () => ({ data: [{ id: ITEM_ID, price: 200, name: 'Paneer Bowl' }], error: null }),
          }),
        }),
      };
    }
    if (table === 'offers') {
      return { select: () => ({ eq: async () => ({ data: opts.offers ?? [], error: null }) }) };
    }
    if (table === 'restaurant_settings' || table === 'restaurant_profile') {
      return {
        select: () => ({
          eq: () => ({
            single: async () => ({ data: null, error: null }),
            maybeSingle: async () => ({ data: null, error: null }),
          }),
        }),
      };
    }
    if (table === 'app_settings') {
      return {
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: {
                delivery_enabled: true,
                max_delivery_radius: 50,
                delivery_flat_upto_2_km: opts.flat,
                delivery_per_km_above_2: opts.rate,
                rider_base_flat_upto_2_km: opts.riderFlat ?? opts.flat,
                rider_base_per_km_above_2: opts.riderRate ?? opts.rate,
                return_pay_enabled: opts.returnPayEnabled,
                return_pay_per_km: opts.returnPayPerKm,
                peak_pay_enabled: opts.peakPayEnabled ?? false,
                peak_pay_start: opts.peakPayStart ?? null,
                peak_pay_end: opts.peakPayEnd ?? null,
                peak_pay_amount: opts.peakPayAmount ?? 0,
              },
              error: null,
            }),
          }),
        }),
      };
    }
    throw new Error(`Unexpected table: ${table}`);
  });
}

describe('Ticket #178 solo order placement freeze', () => {
  const prevEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    clearTripRouteCaches();
    process.env.DELIVERY_CODE_SECRET = 'unit-delivery-code-secret-32chars!';
    process.env.PICKUP_OTP_SECRET = 'unit-pickup-secret-32chars!!!!!!!!';
    process.env.JWT_SECRET = 'unit-jwt-secret-32chars!!!!!!!!!!!';
    process.env.NEXT_PUBLIC_ENABLE_COD = 'true';
    mocks.mockRpc.mockImplementation(async (_fn: string, args: { p_order: { id?: string } }) => ({
      data: args.p_order.id ?? 'order-id',
      error: null,
    }));
  });

  afterEach(() => {
    process.env = { ...prevEnv };
  });

  it('freezes base pay, return pay, and trip total on createOrder without altering customer delivery_fee', async () => {
    mocks.mockRoute.mockResolvedValue({ distanceKm: 3.3, durationSeconds: 600 });
    setupOrderDb({ flat: 20, rate: 12, returnPayEnabled: true, returnPayPerKm: 3 });

    const res = await createOrder(BASE_INPUT);
    expect(res.success).toBe(true);
    const payload = mocks.mockRpc.mock.calls[0][1].p_order;
    expect(payload.delivery_fee).toBe(40);
    expect(payload.rider_base_pay).toBe(40);
    expect(payload.rider_return_pay).toBe(10); // round(3.3 * 3)
    expect(payload.rider_earning).toBe(50);
  });

  it('applies return pay without a flat slab for short distances (<= 2 km)', async () => {
    mocks.mockRoute.mockResolvedValue({ distanceKm: 1.5, durationSeconds: 300 });
    setupOrderDb({ flat: 20, rate: 12, returnPayEnabled: true, returnPayPerKm: 4 });

    const res = await createOrder(BASE_INPUT);
    expect(res.success).toBe(true);
    const payload = mocks.mockRpc.mock.calls[0][1].p_order;
    expect(payload.delivery_fee).toBe(20);
    expect(payload.rider_base_pay).toBe(20);
    expect(payload.rider_return_pay).toBe(6); // round(1.5 * 4)
    expect(payload.rider_earning).toBe(26);
  });

  it('stores zero return pay when return_pay_enabled is false even if rate is non-default', async () => {
    mocks.mockRoute.mockResolvedValue({ distanceKm: 3.3, durationSeconds: 600 });
    setupOrderDb({ flat: 20, rate: 12, returnPayEnabled: false, returnPayPerKm: 5 });

    const res = await createOrder(BASE_INPUT);
    expect(res.success).toBe(true);
    const payload = mocks.mockRpc.mock.calls[0][1].p_order;
    expect(payload.delivery_fee).toBe(40);
    expect(payload.rider_base_pay).toBe(40);
    expect(payload.rider_return_pay).toBe(0);
    expect(payload.rider_earning).toBe(40);
  });

  it('uses rider_base_* rates for frozen rider payout, not the customer charge or defaults (#186)', async () => {
    mocks.mockRoute.mockResolvedValue({ distanceKm: 3.3, durationSeconds: 600 });
    setupOrderDb({
      flat: 20,
      rate: 12,
      riderFlat: 24,
      riderRate: 14,
      returnPayEnabled: true,
      returnPayPerKm: 3,
    });

    const res = await createOrder(BASE_INPUT);
    expect(res.success).toBe(true);
    const payload = mocks.mockRpc.mock.calls[0][1].p_order;
    // Customer fee: round(3.3 * 12) = 40
    expect(payload.delivery_fee).toBe(40);
    // Rider base from rider_base_*: round(3.3 * 14) = 46 (defaults would give 40)
    expect(payload.rider_base_pay).toBe(46);
    expect(payload.rider_return_pay).toBe(10); // round(3.3 * 3)
    expect(payload.rider_earning).toBe(56);
  });

  it('keeps base + return pay frozen even when a free-delivery offer zeroes customer delivery_fee', async () => {
    mocks.mockRoute.mockResolvedValue({ distanceKm: 3.3, durationSeconds: 600 });
    setupOrderDb({
      flat: 20,
      rate: 12,
      returnPayEnabled: true,
      returnPayPerKm: 3,
      offers: [{ id: 'offer-free', type: 'free_delivery', config: { threshold: 100 }, active: true }],
    });

    const res = await createOrder(BASE_INPUT);
    expect(res.success).toBe(true);
    const payload = mocks.mockRpc.mock.calls[0][1].p_order;
    expect(payload.delivery_fee).toBe(0);
    expect(payload.rider_base_pay).toBe(40);
    expect(payload.rider_return_pay).toBe(10);
    expect(payload.rider_earning).toBe(50);
  });

  it('freezes peak pay when placed inside IST window (start inclusive) without changing customer delivery_fee, and zeroes outside (end exclusive)', async () => {
    vi.useFakeTimers();
    try {
      mocks.mockRoute.mockResolvedValue({ distanceKm: 3.3, durationSeconds: 600 });
      setupOrderDb({
        flat: 20,
        rate: 12,
        returnPayEnabled: true,
        returnPayPerKm: 3,
        peakPayEnabled: true,
        peakPayStart: '19:00',
        peakPayEnd: '21:00',
        peakPayAmount: 15,
      });

      // Exact start: 19:00:00 IST = 13:30:00Z -> peak pay applies
      vi.setSystemTime(new Date('2026-12-22T13:30:00.000Z'));
      const inRes = await createOrder(BASE_INPUT);
      expect(inRes.success).toBe(true);
      const inPayload = mocks.mockRpc.mock.calls[0][1].p_order;
      expect(inPayload.delivery_fee).toBe(40);
      expect(inPayload.rider_base_pay).toBe(40);
      expect(inPayload.rider_return_pay).toBe(10);
      expect(inPayload.rider_peak_pay).toBe(15);
      expect(inPayload.rider_earning).toBe(65);

      // Exact end: 21:00:00 IST = 15:30:00Z -> end exclusive, peak pay = 0
      vi.setSystemTime(new Date('2026-12-22T15:30:00.000Z'));
      const outRes = await createOrder(BASE_INPUT);
      expect(outRes.success).toBe(true);
      const outPayload = mocks.mockRpc.mock.calls[1][1].p_order;
      expect(outPayload.delivery_fee).toBe(40);
      expect(outPayload.rider_base_pay).toBe(40);
      expect(outPayload.rider_return_pay).toBe(10);
      expect(outPayload.rider_peak_pay).toBe(0);
      expect(outPayload.rider_earning).toBe(50);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Ticket #178 delivery credit and legacy fallback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearTripRouteCaches();
  });

  function setupAcceptMocks(
    storedEarning: number | null,
    createdAtIso: string = new Date().toISOString(),
  ) {
    let capturedUpdate: Record<string, unknown> | null = null;
    const updateMock = vi.fn((payload: Record<string, unknown>) => {
      capturedUpdate = payload;
      return {
        eq: () => ({
          is: () => ({
            is: () => ({
              is: () => ({
                in: () => ({
                  select: () => Promise.resolve({ data: [{ id: ORDER_ID }], error: null }),
                }),
              }),
            }),
          }),
        }),
      };
    });
    mocks.mockFrom
      .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: async () => ({ data: { rider_id: null, rapido_booked_at: null }, error: null }) }) }) })
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: {
                distance_km: 3.3,
                duration_seconds: 600,
                lat: 24.83,
                lng: 85.01,
                prep_deadline: null,
                created_at: createdAtIso,
                rider_earning: storedEarning,
              },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: { phone: '9000000000', is_online: true, outstanding_penalty_debt: 0, order_returns: [] },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => Promise.resolve({ data: [], error: null }) }) }) })
      .mockReturnValueOnce({ update: updateMock });
    return () => capturedUpdate;
  }

  it('acceptOrder preserves stored trip payout even if return pay config later changes', async () => {
    mocks.mockPayoutConfig.mockResolvedValue({
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: false,
      returnPayPerKm: 3,
    });
    const getCaptured = setupAcceptMocks(50);

    const res = await acceptOrder('valid-token', ORDER_ID, RIDER_ID);
    expect(res.success).toBe(true);
    expect(getCaptured()).toMatchObject({ rider_earning: 50 });
  });

  it('acceptOrder falls back to calculateTripPayout using order created_at when stored rider_earning is null', async () => {
    vi.useFakeTimers();
    try {
      // Current time is OUTSIDE peak window (21:05 IST), but order was placed 10 min earlier INSIDE (20:55 IST)
      vi.setSystemTime(new Date('2026-12-22T15:35:00.000Z'));
      mocks.mockPayoutConfig.mockResolvedValue({
        flatUpTo2Km: 20,
        perKmAbove2: 12,
        returnPayEnabled: true,
        returnPayPerKm: 3,
        peakPayEnabled: true,
        peakPayStart: '19:00',
        peakPayEnd: '21:00',
        peakPayAmount: 15,
      });
      const getCaptured = setupAcceptMocks(null, '2026-12-22T15:25:00.000Z');

      const res = await acceptOrder('valid-token', ORDER_ID, RIDER_ID);
      expect(res.success).toBe(true);
      // base 40 + return 10 + peak 15 = 65
      expect(getCaptured()).toMatchObject({ rider_earning: 65 });
    } finally {
      vi.useRealTimers();
    }
  });

  it('markOrderAsDeliveredRider credits stored rider_earning and falls back to calculateTripPayout when null', async () => {
    mocks.mockPayoutConfig.mockResolvedValue({
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: true,
      returnPayPerKm: 3,
    });

    const programDeliver = (storedEarning: number | null) => {
      mocks.mockFrom
        .mockReturnValueOnce({
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  rider_id: RIDER_ID,
                  order_status: 'out_for_delivery',
                  rider_earning: storedEarning,
                  distance_km: 3.3,
                  batch_id: null,
                  batch_index: null,
                  lat: 24.83,
                  lng: 85.01,
                  pickup_otp_verified_at: new Date().toISOString(),
                  delivery_code_required: false,
                  delivery_code_verified_at: null,
                },
                error: null,
              }),
            }),
          }),
        })
        .mockReturnValueOnce({
          select: () => ({
            eq: () => ({
              single: async () => ({
                data: {
                  current_location: { lat: 24.83, lng: 85.01 },
                  location_updated_at: new Date().toISOString(),
                },
                error: null,
              }),
            }),
          }),
        });
      mocks.mockRpc.mockResolvedValueOnce({ error: null });
    };

    // Stored trip payout (e.g., 55) is credited verbatim even if current config gives 50
    programDeliver(55);
    const storedRes = await markOrderAsDeliveredRider('valid-token', ORDER_ID, RIDER_ID);
    expect(storedRes.success).toBe(true);
    expect(mocks.mockRpc).toHaveBeenLastCalledWith('deliver_order', {
      p_order_id: ORDER_ID,
      p_rider_id: RIDER_ID,
      p_rider_earning: 55,
    });

    // Null stored payout falls back to calculateTripPayout (50)
    programDeliver(null);
    const fallbackRes = await markOrderAsDeliveredRider('valid-token', ORDER_ID, RIDER_ID);
    expect(fallbackRes.success).toBe(true);
    expect(mocks.mockRpc).toHaveBeenLastCalledWith('deliver_order', {
      p_order_id: ORDER_ID,
      p_rider_id: RIDER_ID,
      p_rider_earning: 50,
    });
  });

  it('ownerConfirmDelivery credits stored rider_earning and falls back to calculateTripPayout when null', async () => {
    vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });
    mocks.mockPayoutConfig.mockResolvedValue({
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: true,
      returnPayPerKm: 3,
    });

    const programOverride = (storedEarning: number | null) => {
      mocks.mockFrom.mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: {
                id: ORDER_ID,
                order_status: 'out_for_delivery',
                rider_id: RIDER_ID,
                rider_earning: storedEarning,
                distance_km: 3.3,
                pickup_otp_verified_at: new Date().toISOString(),
                delivery_override_at: null,
                batch_id: null,
                batch_index: null,
                lat: 24.83,
                lng: 85.01,
                payment_method: 'cod',
              },
              error: null,
            }),
          }),
        }),
      });
      mocks.mockRpc.mockResolvedValueOnce({ error: null });
    };

    programOverride(55);
    const storedRes = await ownerConfirmDelivery(ORDER_ID, 'rider GPS stale');
    expect(storedRes.success).toBe(true);
    expect(mocks.mockRpc).toHaveBeenLastCalledWith('deliver_order', {
      p_order_id: ORDER_ID,
      p_rider_id: RIDER_ID,
      p_rider_earning: 55,
      p_override_reason: 'rider GPS stale',
      p_override_by: 'owner',
    });

    programOverride(null);
    const fallbackRes = await ownerConfirmDelivery(ORDER_ID, 'rider GPS stale');
    expect(fallbackRes.success).toBe(true);
    expect(mocks.mockRpc).toHaveBeenLastCalledWith('deliver_order', {
      p_order_id: ORDER_ID,
      p_rider_id: RIDER_ID,
      p_rider_earning: 50,
      p_override_reason: 'rider GPS stale',
      p_override_by: 'owner',
    });
  });
});

describe('Ticket #178 stage-3 post-pickup cancellation strip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearTripRouteCaches();
    mocks.mockPayoutConfig.mockResolvedValue({
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: true,
      returnPayPerKm: 3,
    });
  });

  it('cancelOrder stage 3 strips return pay on new order and keeps return_leg_earning as base pay only', async () => {
    vi.mocked(verifyCustomerSession).mockResolvedValue({
      success: true,
      session: { phone: '9876543210', phoneVerified: true, orderIds: [ORDER_ID] },
    });

    let capturedUpdate: Record<string, unknown> | null = null;
    let capturedReturnInsert: Record<string, unknown> | null = null;

    mocks.mockFrom
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: {
                id: ORDER_ID,
                order_status: 'out_for_delivery',
                customer_phone: '9876543210',
                payment_status: 'pending',
                payment_method: 'cod',
                created_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
                paid_at: null,
                rider_id: RIDER_ID,
                total_amount: 240,
                items: [{ price: 200, quantity: 1 }],
                delivery_fee: 40,
                discount_amount: 0,
                restaurant_id: 't1',
                distance_km: 3.3,
                batch_id: null,
                razorpay_payment_id: null,
                delivered_at: null,
                tax_amount: 0,
                tax_rate: 0,
                rider_earning: 65,
                rider_base_pay: 40,
                rider_return_pay: 10,
                rider_peak_pay: 15,
              },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { tax_enabled: false, gst_rate: 0 }, error: null }),
          }),
        }),
      })
      .mockReturnValueOnce({
        update: (payload: Record<string, unknown>) => {
          capturedUpdate = payload;
          return {
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  select: () => ({
                    single: async () => ({
                      data: { id: ORDER_ID, order_status: 'cancelled', payment_status: 'pending' },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          };
        },
      })
      .mockReturnValueOnce({
        insert: async (payload: Record<string, unknown>) => {
          capturedReturnInsert = payload;
          return { error: null };
        },
      });

    const res = await cancelOrder(ORDER_ID, 'Customer unreachable');
    expect(res.success).toBe(true);
    expect(capturedUpdate).toMatchObject({
      order_status: 'cancelled',
      cancellation_stage: 3,
      rider_return_pay: 0,
      rider_peak_pay: 0,
      rider_earning: 40,
    });
    expect(capturedReturnInsert).toMatchObject({
      order_id: ORDER_ID,
      rider_id: RIDER_ID,
      return_leg_earning: 40, // base pay only, never includes return pay or peak pay
    });
  });

  it('cancelOrder stage 3 treats legacy stored payout as base pay with zero return pay', async () => {
    vi.mocked(verifyCustomerSession).mockResolvedValue({
      success: true,
      session: { phone: '9876543210', phoneVerified: true, orderIds: [ORDER_ID] },
    });

    let capturedUpdate: Record<string, unknown> | null = null;
    let capturedReturnInsert: Record<string, unknown> | null = null;

    mocks.mockFrom
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: {
                id: ORDER_ID,
                order_status: 'out_for_delivery',
                customer_phone: '9876543210',
                payment_status: 'pending',
                payment_method: 'cod',
                created_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
                paid_at: null,
                rider_id: RIDER_ID,
                total_amount: 240,
                items: [{ price: 200, quantity: 1 }],
                delivery_fee: 40,
                discount_amount: 0,
                restaurant_id: 't1',
                distance_km: 3.3,
                batch_id: null,
                razorpay_payment_id: null,
                delivered_at: null,
                tax_amount: 0,
                tax_rate: 0,
                rider_earning: 40,
                rider_base_pay: null,
                rider_return_pay: null,
              },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { tax_enabled: false, gst_rate: 0 }, error: null }),
          }),
        }),
      })
      .mockReturnValueOnce({
        update: (payload: Record<string, unknown>) => {
          capturedUpdate = payload;
          return {
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  select: () => ({
                    single: async () => ({
                      data: { id: ORDER_ID, order_status: 'cancelled', payment_status: 'pending' },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          };
        },
      })
      .mockReturnValueOnce({
        insert: async (payload: Record<string, unknown>) => {
          capturedReturnInsert = payload;
          return { error: null };
        },
      });

    const res = await cancelOrder(ORDER_ID, 'Customer unreachable');
    expect(res.success).toBe(true);
    expect(capturedUpdate).toMatchObject({
      cancellation_stage: 3,
      rider_return_pay: 0,
      rider_earning: 40,
    });
    expect(capturedReturnInsert).toMatchObject({
      return_leg_earning: 40,
    });
  });

  it('updateOrderStatus (admin) stage 3 strips return pay and keeps return_leg_earning as base pay only', async () => {
    vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });

    let capturedUpdate: Record<string, unknown> | null = null;
    let capturedReturnInsert: Record<string, unknown> | null = null;

    mocks.mockFrom
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: {
                order_status: 'out_for_delivery',
                payment_status: 'pending',
                payment_method: 'cod',
                batch_id: null,
                rider_id: RIDER_ID,
                created_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
                paid_at: null,
                total_amount: 240,
                items: [{ price: 200, quantity: 1 }],
                delivery_fee: 40,
                discount_amount: 0,
                restaurant_id: 't1',
                distance_km: 3.3,
                tax_amount: 0,
                tax_rate: 0,
                rider_earning: 65,
                rider_base_pay: 40,
                rider_return_pay: 10,
                rider_peak_pay: 15,
              },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { tax_enabled: false, gst_rate: 0 }, error: null }),
          }),
        }),
      })
      .mockReturnValueOnce({
        update: (payload: Record<string, unknown>) => {
          capturedUpdate = payload;
          return {
            eq: () => ({
              eq: () => ({
                select: () => ({
                  single: async () => ({
                    data: { id: ORDER_ID, payment_status: 'pending' },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        },
      })
      .mockReturnValueOnce({
        insert: async (payload: Record<string, unknown>) => {
          capturedReturnInsert = payload;
          return { error: null };
        },
      });

    const res = await updateOrderStatus(ORDER_ID, 'cancelled', 'Admin stage-3 cancel');
    expect(res.success).toBe(true);
    expect(capturedUpdate).toMatchObject({
      order_status: 'cancelled',
      cancellation_stage: 3,
      rider_return_pay: 0,
      rider_peak_pay: 0,
      rider_earning: 40,
    });
    expect(capturedReturnInsert).toMatchObject({
      order_id: ORDER_ID,
      rider_id: RIDER_ID,
      return_leg_earning: 40,
    });
  });

  it('cancelOrder stage 3 computes return-leg pay from the rider payout config, not the customer delivery fee', async () => {
    mocks.mockPayoutConfig.mockResolvedValueOnce({
      flatUpTo2Km: 30,
      perKmAbove2: 20,
      returnPayEnabled: true,
      returnPayPerKm: 5,
    });
    vi.mocked(verifyCustomerSession).mockResolvedValue({
      success: true,
      session: { phone: '9876543210', phoneVerified: true, orderIds: [ORDER_ID] },
    });

    let capturedUpdate: Record<string, unknown> | null = null;
    let capturedReturnInsert: Record<string, unknown> | null = null;

    mocks.mockFrom
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: {
                id: ORDER_ID,
                order_status: 'out_for_delivery',
                customer_phone: '9876543210',
                payment_status: 'pending',
                payment_method: 'cod',
                created_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
                paid_at: null,
                rider_id: RIDER_ID,
                total_amount: 210,
                items: [{ price: 200, quantity: 1 }],
                delivery_fee: 10,
                discount_amount: 0,
                restaurant_id: 't1',
                distance_km: 3.3,
                batch_id: null,
                razorpay_payment_id: null,
                delivered_at: null,
                tax_amount: 0,
                tax_rate: 0,
                rider_earning: 98,
                rider_base_pay: 66,
                rider_return_pay: 17,
                rider_peak_pay: 15,
              },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { tax_enabled: false, gst_rate: 0 }, error: null }),
          }),
        }),
      })
      .mockReturnValueOnce({
        update: (payload: Record<string, unknown>) => {
          capturedUpdate = payload;
          return {
            eq: () => ({
              eq: () => ({
                eq: () => ({
                  select: () => ({
                    single: async () => ({
                      data: { id: ORDER_ID, order_status: 'cancelled', payment_status: 'pending' },
                      error: null,
                    }),
                  }),
                }),
              }),
            }),
          };
        },
      })
      .mockReturnValueOnce({
        insert: async (payload: Record<string, unknown>) => {
          capturedReturnInsert = payload;
          return { error: null };
        },
      });

    const res = await cancelOrder(ORDER_ID, 'Customer unreachable');
    expect(res.success).toBe(true);
    // Stored base pay 66 retained; return 17 and peak 15 stripped.
    expect(capturedUpdate).toMatchObject({
      order_status: 'cancelled',
      cancellation_stage: 3,
      rider_return_pay: 0,
      rider_peak_pay: 0,
      rider_earning: 66,
    });
    // Return leg = base rules from rider config 30/20: round(3.3 * 20) = 66,
    // far above the ₹10 customer delivery fee and excluding return/peak pay.
    expect(capturedReturnInsert).toMatchObject({
      order_id: ORDER_ID,
      rider_id: RIDER_ID,
      return_leg_earning: 66,
    });
  });

  it('updateOrderStatus stage 3 computes return-leg pay from the rider payout config, not the customer delivery fee', async () => {
    mocks.mockPayoutConfig.mockResolvedValueOnce({
      flatUpTo2Km: 30,
      perKmAbove2: 20,
      returnPayEnabled: true,
      returnPayPerKm: 5,
    });
    vi.mocked(verifyAdminSession).mockResolvedValue({ success: true });

    let capturedUpdate: Record<string, unknown> | null = null;
    let capturedReturnInsert: Record<string, unknown> | null = null;

    mocks.mockFrom
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            single: async () => ({
              data: {
                order_status: 'out_for_delivery',
                payment_status: 'pending',
                payment_method: 'cod',
                batch_id: null,
                rider_id: RIDER_ID,
                created_at: new Date(Date.now() - 20 * 60 * 1000).toISOString(),
                paid_at: null,
                total_amount: 210,
                items: [{ price: 200, quantity: 1 }],
                delivery_fee: 10,
                discount_amount: 0,
                restaurant_id: 't1',
                distance_km: 3.3,
                tax_amount: 0,
                tax_rate: 0,
                rider_earning: 98,
                rider_base_pay: 66,
                rider_return_pay: 17,
                rider_peak_pay: 15,
              },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { tax_enabled: false, gst_rate: 0 }, error: null }),
          }),
        }),
      })
      .mockReturnValueOnce({
        update: (payload: Record<string, unknown>) => {
          capturedUpdate = payload;
          return {
            eq: () => ({
              eq: () => ({
                select: () => ({
                  single: async () => ({
                    data: { id: ORDER_ID, payment_status: 'pending' },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        },
      })
      .mockReturnValueOnce({
        insert: async (payload: Record<string, unknown>) => {
          capturedReturnInsert = payload;
          return { error: null };
        },
      });

    const res = await updateOrderStatus(ORDER_ID, 'cancelled', 'Admin stage-3 cancel');
    expect(res.success).toBe(true);
    expect(capturedUpdate).toMatchObject({
      order_status: 'cancelled',
      cancellation_stage: 3,
      rider_return_pay: 0,
      rider_peak_pay: 0,
      rider_earning: 66,
    });
    expect(capturedReturnInsert).toMatchObject({
      order_id: ORDER_ID,
      rider_id: RIDER_ID,
      return_leg_earning: 66,
    });
  });
});

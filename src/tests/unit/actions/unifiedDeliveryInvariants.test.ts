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
  unstable_cache: (fn: unknown) => fn,
}));

import { createOrder } from '@/app/actions/orderActions';
import { acceptOrder } from '@/app/actions/riderActions.server';
import { computeSettlementBreakdown } from '@/lib/riderPayout';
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

interface OrderDbOptions {
  customerFlat: number;
  customerRate: number;
  riderBaseFlat: number;
  riderBaseRate: number;
  offers?: Array<{ id: string; type: string; config: Record<string, unknown>; active: boolean }>;
}

function setupOrderDb(opts: OrderDbOptions) {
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
                delivery_flat_upto_2_km: opts.customerFlat,
                delivery_per_km_above_2: opts.customerRate,
                rider_base_flat_upto_2_km: opts.riderBaseFlat,
                rider_base_per_km_above_2: opts.riderBaseRate,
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

describe('Customer delivery charge and rider payout independence invariants (#183)', () => {
  const prevEnv = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
    clearTripRouteCaches();
    process.env.DELIVERY_CODE_SECRET = 'unit-delivery-code-secret-32chars!';
    process.env.PICKUP_OTP_SECRET = 'unit-pickup-secret-32chars!!!!!!!!';
    process.env.JWT_SECRET = 'unit-jwt-secret-32chars!!!!!!!!!!!';
    process.env.NEXT_PUBLIC_ENABLE_COD = 'true';
    mocks.mockRoute.mockResolvedValue({ distanceKm: 3.3, durationSeconds: 600 });
    mocks.mockRpc.mockImplementation(async (_fn: string, args: { p_order: { id?: string } }) => ({
      data: args.p_order.id ?? 'order-id',
      error: null,
    }));
  });

  afterEach(() => {
    process.env = { ...prevEnv };
  });

  it('prices customer fee from customer columns and rider payout from rider base columns, freezing changing customer config', async () => {
    setupOrderDb({ customerFlat: 20, customerRate: 12, riderBaseFlat: 20, riderBaseRate: 12 });
    const firstRes = await createOrder(BASE_INPUT);
    expect(firstRes.success).toBe(true);
    const firstPayload = mocks.mockRpc.mock.calls[0][1].p_order;
    expect(firstPayload.delivery_fee).toBe(40);
    expect(firstPayload.rider_earning).toBe(40);
    expect(firstPayload.rider_base_pay).toBe(40);
    expect(firstPayload.rider_return_pay).toBe(0);
    expect(firstPayload.rider_peak_pay).toBe(0);

    // Owner raises only the customer delivery charge to ₹30 flat / ₹20 per km.
    // New order: customer pays 66, rider still earns 40 from rider base columns.
    mocks.mockRpc.mockClear();
    clearTripRouteCaches();
    setupOrderDb({ customerFlat: 30, customerRate: 20, riderBaseFlat: 20, riderBaseRate: 12 });
    const secondRes = await createOrder(BASE_INPUT);
    expect(secondRes.success).toBe(true);
    const secondPayload = mocks.mockRpc.mock.calls[0][1].p_order;
    expect(secondPayload.delivery_fee).toBe(66);
    expect(secondPayload.rider_earning).toBe(40);
    expect(secondPayload.rider_base_pay).toBe(40);

    // Accepting the first order after the customer charge hike must keep its stored 40.
    mocks.mockPayoutConfig.mockResolvedValue({ flatUpTo2Km: 20, perKmAbove2: 12 });
    let capturedAcceptUpdate: Record<string, unknown> | null = null;
    const updateMock = vi.fn((payload: Record<string, unknown>) => {
      capturedAcceptUpdate = payload;
      return {
        eq: () => ({
          is: () => ({
            is: () => ({
              in: () => ({
                select: () => Promise.resolve({ data: [{ id: ORDER_ID }], error: null }),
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
                created_at: new Date().toISOString(),
                rider_earning: 40,
              },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: async () => ({ data: { phone: '9000000000', is_online: true, outstanding_penalty_debt: 0, order_returns: [] }, error: null }) }) }) })
      .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => Promise.resolve({ data: [], error: null }) }) }) })
      .mockReturnValueOnce({ update: updateMock });

    const acceptRes = await acceptOrder('valid-token', ORDER_ID, RIDER_ID);
    expect(acceptRes.success).toBe(true);
    expect(capturedAcceptUpdate).toMatchObject({ rider_earning: 40 });
  });

  it('keeps rider payout on rider base columns when the customer charge is lower or zero', async () => {
    setupOrderDb({
      customerFlat: 10,
      customerRate: 5,
      riderBaseFlat: 30,
      riderBaseRate: 20,
      offers: [{ id: 'offer-free', type: 'free_delivery', config: { threshold: 100 }, active: true }],
    });

    const res = await createOrder(BASE_INPUT);
    expect(res.success).toBe(true);
    const payload = mocks.mockRpc.mock.calls[0][1].p_order;
    // Free delivery zeroes only the customer charge; rider earns 3.3 km * ₹20 = ₹66.
    expect(payload.delivery_fee).toBe(0);
    expect(payload.rider_earning).toBe(66);
    expect(payload.rider_base_pay).toBe(66);
  });

  it('keeps the stored earning when the order has coordinates but no route distance', async () => {
    mocks.mockPayoutConfig.mockResolvedValue({ flatUpTo2Km: 20, perKmAbove2: 20 });
    let capturedAcceptUpdate: Record<string, unknown> | null = null;
    const updateMock = vi.fn((payload: Record<string, unknown>) => {
      capturedAcceptUpdate = payload;
      return {
        eq: () => ({
          is: () => ({
            is: () => ({
              in: () => ({
                select: () => Promise.resolve({ data: [{ id: ORDER_ID }], error: null }),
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
                distance_km: null,
                duration_seconds: null,
                lat: 24.83,
                lng: 85.01,
                prep_deadline: null,
                created_at: new Date().toISOString(),
                rider_earning: 40,
              },
              error: null,
            }),
          }),
        }),
      })
      .mockReturnValueOnce({ select: () => ({ eq: () => ({ single: async () => ({ data: { phone: '9000000000', is_online: true, outstanding_penalty_debt: 0, order_returns: [] }, error: null }) }) }) })
      .mockReturnValueOnce({ select: () => ({ eq: () => ({ not: () => Promise.resolve({ data: [], error: null }) }) }) })
      .mockReturnValueOnce({ update: updateMock });

    const acceptRes = await acceptOrder('valid-token', ORDER_ID, RIDER_ID);
    expect(acceptRes.success).toBe(true);
    expect(capturedAcceptUpdate).toMatchObject({ rider_earning: 40 });
  });

  it('settlement pays stored earnings and recomputes missing earnings from the rider payout base config only', () => {
    const breakdown = computeSettlementBreakdown(
      [
        { rider_earning: 40, distance_km: 3.3 },
        { rider_earning: null, distance_km: 3.3 },
      ],
      [],
      [],
      { flatUpTo2Km: 20, perKmAbove2: 12 },
    );
    expect(breakdown.deliveredEarnings).toBe(80);
    expect(breakdown.netTotal).toBe(80);

    const riderOnly = computeSettlementBreakdown(
      [{ rider_earning: null, distance_km: 3.3 }],
      [],
      [],
      { flatUpTo2Km: 30, perKmAbove2: 20 },
    );
    expect(riderOnly.deliveredEarnings).toBe(66);
    expect(riderOnly.deliveredBasePay).toBe(66);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockFrom: vi.fn(),
  mockRpc: vi.fn(),
  mockVerifyAdminSession: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: mocks.mockVerifyAdminSession,
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.mockFrom, rpc: mocks.mockRpc },
}));

vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: vi.fn().mockResolvedValue({
    flatUpTo2Km: 20,
    perKmAbove2: 12,
    returnPayEnabled: false,
    returnPayPerKm: 3,
    peakPayEnabled: false,
    peakPayStart: null,
    peakPayEnd: null,
    peakPayAmount: 0,
  }),
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
  unstable_cache: (fn: unknown) => fn,
}));

vi.mock('@/lib/validation', () => ({
  getRestoCoordinates: vi.fn().mockReturnValue({ lat: 24.79, lng: 85.01 }),
  isValidUUID: (id: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
}));

vi.mock('@/lib/razorpay', () => ({
  getRazorpayClient: vi.fn(),
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: vi.fn(),
  getGoogleMapsTripRouteData: vi.fn(),
  getGoogleMapsRouteMatrixData: vi.fn(),
}));

vi.mock('@/lib/orderRoute', () => ({
  ensureOrderRoutePolyline: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/batchDissolution', () => ({
  dissolveBatchForOrder: vi.fn().mockResolvedValue({ success: true }),
}));

import { getWeeklyRiderPayouts } from '@/app/actions/ownerActions';

type Row = Record<string, unknown>;
type QueryResult = { data: unknown; error: unknown };

function installPayoutDb(options: { delivered?: Row[]; cancelled?: Row[]; riders?: Row[] } = {}) {
  const riders = options.riders ?? [
    { id: 'rider-1', name: 'Rider One', phone: '1', is_online: true, outstanding_penalty_debt: 0 },
  ];
  mocks.mockFrom.mockImplementation((table: string) => {
    if (table === 'orders') {
      const eqFilters: Array<[string, unknown]> = [];
      const notFilters: Array<[string, string, unknown]> = [];
      const gteFilters: Array<[string, string]> = [];
      const chain: Record<string, unknown> = {
        select: () => chain,
        is: () => chain,
        eq: (column: string, value: unknown) => {
          eqFilters.push([column, value]);
          return chain;
        },
        not: (column: string, operator: string, value: unknown) => {
          notFilters.push([column, operator, value]);
          return chain;
        },
        gte: (column: string, value: string) => {
          gteFilters.push([column, value]);
          return chain;
        },
        order: () => Promise.resolve<QueryResult>({ data: options.delivered ?? [], error: null }),
        lte: () => {
          const rows = (options.cancelled ?? []).filter((row) => {
            const eqMatches = eqFilters.every(([column, value]) => row[column] === value);
            const notMatches = notFilters.every(([column, operator, value]) => {
              if (operator === 'is' && value === null) {
                return row[column] !== null && row[column] !== undefined;
              }
              return true;
            });
            const gteMatches = gteFilters.every(
              ([column, value]) => String(row[column] ?? '') >= value,
            );
            return eqMatches && notMatches && gteMatches;
          });
          return Promise.resolve<QueryResult>({ data: rows, error: null });
        },
      };
      return chain;
    }
    if (table === 'order_returns') {
      const chain: Record<string, unknown> = {
        select: () => chain,
        in: () => chain,
        gte: () => Promise.resolve<QueryResult>({ data: [], error: null }),
        gt: () => chain,
        is: () => Promise.resolve<QueryResult>({ data: [], error: null }),
        then: (resolve: (value: QueryResult) => unknown) =>
          Promise.resolve<QueryResult>({ data: [], error: null }).then(resolve),
      };
      return chain;
    }
    if (table === 'rider_settlements') {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => Promise.resolve<QueryResult>({ data: [], error: null }),
      };
      return chain;
    }
    if (table === 'riders') {
      const chain: Record<string, unknown> = {
        select: () => chain,
        in: () => Promise.resolve<QueryResult>({ data: riders, error: null }),
      };
      return chain;
    }
    throw new Error(`unexpected table ${table}`);
  });
}

const NOW_ISO = new Date().toISOString();

beforeEach(() => {
  vi.clearAllMocks();
  mocks.mockVerifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
});

describe('getWeeklyRiderPayouts includes owner-cancelled orders', () => {
  it('counts an owner-cancelled stage-2 order with an assigned rider as cancelled-leg earnings', async () => {
    installPayoutDb({
      cancelled: [
        {
          rider_id: 'rider-1',
          rider_earning: 49,
          cancelled_by: 'owner',
          cancellation_stage: 2,
          order_status: 'cancelled',
          deleted_at: null,
          updated_at: NOW_ISO,
        },
      ],
    });

    const result = await getWeeklyRiderPayouts();

    expect(result.success).toBe(true);
    expect(result.data).toHaveLength(1);
    expect(result.data![0]).toMatchObject({
      riderId: 'rider-1',
      weekDeliveries: 0,
      cancelledLegEarnings: 49,
      weekTotalDue: 49,
      balance: 49,
      hasPayableActivity: true,
    });
  });

  it('excludes cancelled rows without a cancellation stage or rider from the aggregation', async () => {
    installPayoutDb({
      cancelled: [
        {
          rider_id: 'rider-1',
          rider_earning: 49,
          cancelled_by: 'owner',
          cancellation_stage: null,
          order_status: 'cancelled',
          deleted_at: null,
          updated_at: NOW_ISO,
        },
        {
          rider_id: null,
          rider_earning: 49,
          cancelled_by: 'owner',
          cancellation_stage: 1,
          order_status: 'cancelled',
          deleted_at: null,
          updated_at: NOW_ISO,
        },
      ],
    });

    const result = await getWeeklyRiderPayouts();

    expect(result.success).toBe(true);
    expect(result.data).toEqual([]);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockFrom: vi.fn(),
  mockVerifyAdminSession: vi.fn(),
  mockGetLicensePlanInfo: vi.fn(),
  loggerError: vi.fn(),
  loggerWarn: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: mocks.mockVerifyAdminSession,
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.mockFrom },
}));

vi.mock('@/lib/license', () => ({
  getLicensePlanInfo: mocks.mockGetLicensePlanInfo,
}));

vi.mock('@/lib/logger', () => ({
  logger: {
    error: mocks.loggerError,
    warn: mocks.loggerWarn,
    info: vi.fn(),
    log: vi.fn(),
  },
}));

vi.mock('next/cache', () => ({
  revalidatePath: vi.fn(),
}));

vi.mock('@/lib/validation', () => ({
  getRestoCoordinates: vi.fn().mockReturnValue({ lat: 24.79, lng: 85.01 }),
  isValidUUID: (id: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
}));

vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: vi.fn().mockResolvedValue({
    flatUpTo2Km: 20,
    perKmAbove2: 12,
  }),
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: vi.fn(),
  getGoogleMapsTripRouteData: vi.fn(),
  getGoogleMapsRouteMatrixData: vi.fn(),
}));

vi.mock('@/lib/orderRoute', () => ({
  ensureOrderRoutePolyline: vi.fn().mockResolvedValue(null),
}));

vi.mock('@/lib/razorpay', () => ({
  getRazorpayClient: vi.fn(),
}));

import { getOwnerDashboardSnapshot } from '@/app/actions/ownerActions';
import { OWNER_ORDER_COLUMNS } from '@/lib/ownerOrderColumns';
import { buildOrderSearchOrClause } from '@/lib/orderSearch';

type QueryResult = { data?: unknown; error?: unknown; count?: number | null };

function resolvedChain(result: QueryResult) {
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'is', 'eq', 'neq', 'gte', 'in', 'not', 'order', 'limit', 'or']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.then = (
    onFulfilled: (value: QueryResult) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => Promise.resolve(result).then(onFulfilled, onRejected);
  return chain;
}

function deferredChain() {
  let resolveFn!: (value: QueryResult) => void;
  const promise = new Promise<QueryResult>((resolve) => {
    resolveFn = resolve;
  });
  const chain: Record<string, unknown> = {};
  for (const method of ['select', 'is', 'eq', 'neq', 'gte', 'in', 'not', 'order', 'limit', 'or']) {
    chain[method] = vi.fn(() => chain);
  }
  chain.then = (
    onFulfilled: (value: QueryResult) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => promise.then(onFulfilled, onRejected);
  return { chain, resolve: resolveFn };
}

function queuedFrom(...results: Array<QueryResult | Record<string, unknown>>) {
  for (const result of results) {
    mocks.mockFrom.mockReturnValueOnce(
      'then' in result ? result : resolvedChain(result),
    );
  }
}

const ORDER_A_ID = '11111111-2222-3333-4444-555555555555';
const ORDER_B_ID = '22222222-3333-4444-5555-666666666666';
const RIDER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const starterInfo = {
  state: 'active' as const,
  planId: 'starter',
  includedOrders: 250,
  overageRateINR: 2.5,
  priceLocked: false,
  priceINR: null,
  planExpiry: '2027-03-31',
};

const orderBRow = {
  id: ORDER_B_ID,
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
  id: ORDER_A_ID,
  order_status: 'ready',
  rider_id: RIDER_ID,
  batch_id: null,
  lat: 24.80,
  lng: 85.02,
  distance_km: 1.5,
  duration_seconds: 300,
  prep_deadline: '2099-01-01T00:00:00.000Z',
  rider_accepted_at: '2026-05-31T10:00:00.000Z',
  food_ready_at: null,
};
const riderRow = {
  id: RIDER_ID,
  name: 'Rider X',
  current_location: { lat: 24.791, lng: 85.011 },
  is_online: true,
  is_active: true,
};

describe('getOwnerDashboardSnapshot', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockVerifyAdminSession.mockResolvedValue({
      success: true,
      session: { role: 'admin' },
    });
    mocks.mockGetLicensePlanInfo.mockResolvedValue(starterInfo);
  });

  it('rejects unauthorized callers with one session check and no data queries', async () => {
    mocks.mockVerifyAdminSession.mockResolvedValueOnce({
      success: false,
      error: 'Unauthorized',
    });

    const result = await getOwnerDashboardSnapshot();

    expect(result).toEqual({ success: false, error: 'Unauthorized' });
    expect(mocks.mockVerifyAdminSession).toHaveBeenCalledTimes(1);
    expect(mocks.mockFrom).not.toHaveBeenCalled();
    expect(mocks.mockGetLicensePlanInfo).not.toHaveBeenCalled();
  });

  it('returns all dashboard sections with a single session check', async () => {
    const visibleOrder = {
      id: 'order-visible',
      order_status: 'preparing',
      payment_method: 'cod',
      paid_at: null,
      created_at: '2026-12-17T09:00:00.000Z',
      updated_at: '2026-12-17T09:01:00.000Z',
      items: [],
    };
    queuedFrom(
      // orders, recommendations candidates, lost-batch held orders, pending returns, usage count
      { data: [visibleOrder], error: null },
      { data: [orderBRow], error: null },
      { data: [], error: null },
      { data: [{ order_id: 'return-1' }], error: null },
      { count: 42, error: null },
      // recommendation follow-ups: anchors, active counts, riders
      { data: [anchorRow], error: null },
      { data: [{ rider_id: RIDER_ID }], error: null },
      { data: [riderRow], error: null },
    );

    const result = await getOwnerDashboardSnapshot({ query: '999' });

    expect(result.success).toBe(true);
    expect(mocks.mockVerifyAdminSession).toHaveBeenCalledTimes(1);
    expect(result.data?.orders.map((o) => o.id)).toEqual(['order-visible']);
    expect(result.data?.recommendations).toEqual([
      expect.objectContaining({
        kind: 'combine',
        orderBId: ORDER_B_ID,
        riderId: RIDER_ID,
        riderName: 'Rider X',
      }),
    ]);
    expect(result.data?.lostBatchAlerts).toEqual([]);
    expect(result.data?.pendingReturnIds).toEqual(['return-1']);
    expect(result.data?.usage).toMatchObject({
      ordersUsed: 42,
      planName: 'Starter',
      includedOrders: 250,
      overageOrders: 0,
    });
    expect(result.data?.failed).toBeUndefined();
  });

  it('starts independent reads in parallel after the auth check', async () => {
    const orders = deferredChain();
    const recCandidates = deferredChain();
    const alertsHeld = deferredChain();
    const pending = deferredChain();
    const usageCount = deferredChain();
    mocks.mockFrom
      .mockReturnValueOnce(orders.chain)
      .mockReturnValueOnce(recCandidates.chain)
      .mockReturnValueOnce(alertsHeld.chain)
      .mockReturnValueOnce(pending.chain)
      .mockReturnValueOnce(usageCount.chain);

    const snapshotPromise = getOwnerDashboardSnapshot();
    await Promise.resolve();
    await Promise.resolve();

    // Every top-level read must already be in flight before any resolves.
    expect(mocks.mockFrom).toHaveBeenCalledTimes(5);

    orders.resolve({ data: [], error: null });
    recCandidates.resolve({ data: [], error: null });
    alertsHeld.resolve({ data: [], error: null });
    pending.resolve({ data: [], error: null });
    usageCount.resolve({ count: 0, error: null });

    const result = await snapshotPromise;
    expect(result.success).toBe(true);
    expect(mocks.mockVerifyAdminSession).toHaveBeenCalledTimes(1);
  });

  it('passes the sanitized search query, cursor, and release-window rules to the orders read', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));
    try {
      const ordersChain = resolvedChain({
        data: [
          {
            id: 'confirmed-inside-window',
            order_status: 'confirmed',
            payment_method: 'cod',
            paid_at: null,
            created_at: '2026-12-17T09:59:50.000Z',
          },
          {
            id: 'confirmed-released',
            order_status: 'confirmed',
            payment_method: 'cod',
            paid_at: null,
            created_at: '2026-12-17T09:58:00.000Z',
          },
          { id: 'preparing', order_status: 'preparing', payment_method: 'cod', created_at: '2026-12-17T09:59:00.000Z' },
        ],
        error: null,
      });
      queuedFrom(
        ordersChain,
        { data: [], error: null }, // recommendations
        { data: [], error: null }, // lost-batch alerts
        { data: [], error: null }, // pending returns
        { count: 0, error: null }, // usage count
      );

      const since = '2026-12-17T09:57:00.000Z';
      const result = await getOwnerDashboardSnapshot({
        query: '999 ,(744',
        updatedSince: since,
      });

      expect(ordersChain.select).toHaveBeenCalledWith(OWNER_ORDER_COLUMNS);
      expect(ordersChain.or).toHaveBeenCalledWith(buildOrderSearchOrClause('999 744'));
      expect(ordersChain.gte).toHaveBeenCalledWith('updated_at', since);
      expect(result.data?.orders.map((o) => o.id)).toEqual([
        'confirmed-released',
        'preparing',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('omits usage work when includeUsage is false', async () => {
    queuedFrom(
      { data: [], error: null }, // orders
      { data: [], error: null }, // recommendations
      { data: [], error: null }, // lost-batch alerts
      { data: [], error: null }, // pending returns
    );

    const result = await getOwnerDashboardSnapshot({ includeUsage: false });

    expect(result.success).toBe(true);
    expect(result.data?.usage).toBeNull();
    expect(result.data?.failed).toBeUndefined();
    expect(mocks.mockGetLicensePlanInfo).not.toHaveBeenCalled();
    expect(mocks.mockFrom).toHaveBeenCalledTimes(4);
  });

  it('skips the orders read when includeOrders is false', async () => {
    const selectSpies: Array<ReturnType<typeof vi.fn>> = [];
    const trackingChain = (result: QueryResult) => {
      const chain = resolvedChain(result);
      selectSpies.push(chain.select as ReturnType<typeof vi.fn>);
      return chain;
    };
    mocks.mockFrom
      .mockReturnValueOnce(trackingChain({ data: [], error: null })) // rec candidates
      .mockReturnValueOnce(trackingChain({ data: [], error: null })) // alerts held
      .mockReturnValueOnce(trackingChain({ data: [{ order_id: 'r1' }], error: null })) // pending
      .mockReturnValueOnce(trackingChain({ count: 1, error: null })); // usage count

    const result = await getOwnerDashboardSnapshot({ includeOrders: false });

    expect(result.success).toBe(true);
    expect(result.data?.orders).toEqual([]);
    expect(result.data?.pendingReturnIds).toEqual(['r1']);
    expect(selectSpies.some((spy) => spy.mock.calls[0]?.[0] === OWNER_ORDER_COLUMNS)).toBe(false);
  });

  it('supports a pending-returns-only snapshot for post-return refresh', async () => {
    mocks.mockFrom.mockReturnValueOnce(
      resolvedChain({ data: [{ order_id: 'r1' }, { order_id: 'r2' }], error: null }),
    );

    const result = await getOwnerDashboardSnapshot({
      includeOrders: false,
      includeRecommendations: false,
      includeLostBatchAlerts: false,
      includeUsage: false,
    });

    expect(result.success).toBe(true);
    expect(result.data).toEqual({
      orders: [],
      recommendations: [],
      lostBatchAlerts: [],
      pendingReturnIds: ['r1', 'r2'],
      usage: null,
    });
    expect(mocks.mockFrom).toHaveBeenCalledTimes(1);
    expect(mocks.mockFrom).toHaveBeenCalledWith('order_returns');
    expect(mocks.mockGetLicensePlanInfo).not.toHaveBeenCalled();
  });

  it('returns the other sections when one read fails and records the failed section', async () => {
    queuedFrom(
      { data: null, error: { message: 'orders down' } },
      { data: [], error: null },
      { data: [], error: null },
      { data: [{ order_id: 'r1' }], error: null },
      { count: 3, error: null },
    );

    const result = await getOwnerDashboardSnapshot();

    expect(result.success).toBe(true);
    expect(result.data?.orders).toEqual([]);
    expect(result.data?.pendingReturnIds).toEqual(['r1']);
    expect(result.data?.usage?.ordersUsed).toBe(3);
    expect(result.data?.failed).toEqual({ orders: 'orders down' });
  });

  it('returns orders and advisories when usage is unavailable', async () => {
    mocks.mockGetLicensePlanInfo.mockResolvedValueOnce(null);
    queuedFrom(
      { data: [{ id: 'o1', order_status: 'preparing' }], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { data: [], error: null },
      { count: 5, error: null },
    );

    const result = await getOwnerDashboardSnapshot();

    expect(result.success).toBe(true);
    expect(result.data?.orders.map((o) => o.id)).toEqual(['o1']);
    expect(result.data?.usage).toBeNull();
    expect(result.data?.failed).toEqual({ usage: 'License unconfigured' });
  });
});

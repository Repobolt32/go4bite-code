// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  verifyAdminSession: vi.fn(),
  readOwnerOrders: vi.fn(),
  readBatchRecommendations: vi.fn(),
  readLostBatchAlerts: vi.fn(),
  readPendingReturnOrderIds: vi.fn(),
  computeMonthlyUsage: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: mocks.verifyAdminSession,
}));

vi.mock('@/lib/ownerOrdersRead', () => ({
  readOwnerOrders: mocks.readOwnerOrders,
}));

vi.mock('@/lib/ownerAdvisoriesRead', () => ({
  readBatchRecommendations: mocks.readBatchRecommendations,
  readLostBatchAlerts: mocks.readLostBatchAlerts,
  readPendingReturnOrderIds: mocks.readPendingReturnOrderIds,
  BATCH_ORDER_COLS: 'id',
  toBatchableOrder: vi.fn(),
}));

vi.mock('@/lib/monthlyUsage', () => ({
  computeMonthlyUsage: mocks.computeMonthlyUsage,
}));

import { getOwnerDashboardSnapshot } from '@/app/actions/ownerActions';
import { GET as getDashboardSnapshotRoute } from '@/app/api/admin/dashboard-snapshot/route';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('owner dashboard snapshot (action + GET route)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readOwnerOrders.mockResolvedValue({ success: true, data: [] });
    mocks.readBatchRecommendations.mockResolvedValue({ success: true, data: [] });
    mocks.readLostBatchAlerts.mockResolvedValue({ success: true, data: [] });
    mocks.readPendingReturnOrderIds.mockResolvedValue({ success: true, data: [] });
    mocks.computeMonthlyUsage.mockResolvedValue({
      success: true,
      data: {
        ordersUsed: 12,
        planId: 'starter',
        planName: 'Starter',
        priceINR: 999,
        includedOrders: 250,
        unlimited: false,
        overageOrders: 0,
        overageChargeINR: 0,
        priceLocked: false,
        planExpiry: '2027-03-31',
        licenseState: 'active',
        daysUntilExpiry: 20,
        istDay: 18,
        istDaysInMonth: 31,
      },
    });
  });

  it('rejects unauthorized callers on Server Action and GET route before any query runs', async () => {
    mocks.verifyAdminSession.mockResolvedValue({ success: false, error: 'Unauthorized' });

    const actionRes = await getOwnerDashboardSnapshot();
    expect(actionRes).toEqual({ success: false, error: 'Unauthorized' });

    const routeRes = await getDashboardSnapshotRoute(
      new NextRequest('http://localhost/api/admin/dashboard-snapshot'),
    );
    expect(routeRes.status).toBe(401);

    expect(mocks.readOwnerOrders).not.toHaveBeenCalled();
    expect(mocks.readBatchRecommendations).not.toHaveBeenCalled();
    expect(mocks.readLostBatchAlerts).not.toHaveBeenCalled();
    expect(mocks.readPendingReturnOrderIds).not.toHaveBeenCalled();
    expect(mocks.computeMonthlyUsage).not.toHaveBeenCalled();
  });

  it('checks auth once and runs all requested reads in parallel after auth', async () => {
    const authGate = deferred<{ success: boolean }>();
    mocks.verifyAdminSession.mockReturnValue(authGate.promise);

    const ordersDef = deferred<{ success: boolean; data: unknown[] }>();
    const recsDef = deferred<{ success: boolean; data: unknown[] }>();
    const alertsDef = deferred<{ success: boolean; data: unknown[] }>();
    const returnsDef = deferred<{ success: boolean; data: string[] }>();
    const usageDef = deferred<{ success: boolean; data: unknown }>();

    mocks.readOwnerOrders.mockReturnValue(ordersDef.promise);
    mocks.readBatchRecommendations.mockReturnValue(recsDef.promise);
    mocks.readLostBatchAlerts.mockReturnValue(alertsDef.promise);
    mocks.readPendingReturnOrderIds.mockReturnValue(returnsDef.promise);
    mocks.computeMonthlyUsage.mockReturnValue(usageDef.promise);

    const pending = getOwnerDashboardSnapshot({ query: 'Riya', updatedSince: '2026-12-18T10:00:00.000Z' });
    await Promise.resolve();

    // Nothing runs before auth resolves.
    expect(mocks.readOwnerOrders).not.toHaveBeenCalled();

    authGate.resolve({ success: true });
    await vi.waitFor(() => {
      expect(mocks.readOwnerOrders).toHaveBeenCalledTimes(1);
      expect(mocks.readBatchRecommendations).toHaveBeenCalledTimes(1);
      expect(mocks.readLostBatchAlerts).toHaveBeenCalledTimes(1);
      expect(mocks.readPendingReturnOrderIds).toHaveBeenCalledTimes(1);
      expect(mocks.computeMonthlyUsage).toHaveBeenCalledTimes(1);
    });

    expect(mocks.verifyAdminSession).toHaveBeenCalledTimes(1);
    expect(mocks.readOwnerOrders).toHaveBeenCalledWith({
      query: 'Riya',
      updatedSince: '2026-12-18T10:00:00.000Z',
    });

    ordersDef.resolve({ success: true, data: [{ id: 'ord-1' }] });
    recsDef.resolve({ success: true, data: [{ kind: 'combine', orderBId: 'ord-2' }] });
    alertsDef.resolve({ success: true, data: [{ kind: 'merge', orderAId: 'ord-3' }] });
    returnsDef.resolve({ success: true, data: ['ord-4'] });
    usageDef.resolve({ success: true, data: { ordersUsed: 5, daysUntilExpiry: 10 } });

    const res = await pending;
    expect(res.success).toBe(true);
    expect(res.data).toEqual({
      orders: [{ id: 'ord-1' }],
      recommendations: [{ kind: 'combine', orderBId: 'ord-2' }],
      lostBatchAlerts: [{ kind: 'merge', orderAId: 'ord-3' }],
      pendingReturnIds: ['ord-4'],
      usage: { ordersUsed: 5, daysUntilExpiry: 10 },
    });
  });

  it('isolates section failures without failing healthy sections', async () => {
    mocks.verifyAdminSession.mockResolvedValue({ success: true });
    mocks.readOwnerOrders.mockResolvedValue({ success: true, data: [{ id: 'ord-1' }] });
    mocks.readBatchRecommendations.mockRejectedValue(new Error('matrix down'));
    mocks.readPendingReturnOrderIds.mockResolvedValue({ success: true, data: ['ret-1'] });

    const res = await getOwnerDashboardSnapshot({ includeUsage: false });

    expect(res.success).toBe(true);
    expect(res.data?.orders).toEqual([{ id: 'ord-1' }]);
    expect(res.data?.recommendations).toEqual([]);
    expect(res.data?.pendingReturnIds).toEqual(['ret-1']);
    expect(res.data?.usage).toBeNull();
    expect(res.data?.failed).toEqual({ recommendations: 'Recommendations unavailable' });
    expect(mocks.computeMonthlyUsage).not.toHaveBeenCalled();
  });

  it('GET /api/admin/dashboard-snapshot forwards query flags and sets no-store header', async () => {
    mocks.verifyAdminSession.mockResolvedValue({ success: true });
    mocks.readPendingReturnOrderIds.mockResolvedValue({ success: true, data: ['ret-9'] });

    const req = new NextRequest(
      'http://localhost/api/admin/dashboard-snapshot?includeOrders=0&includeRecommendations=0&includeAlerts=0&includeReturns=1&includeUsage=0&q=Ananya&since=2026-12-18T00:00:00Z',
    );
    const res = await getDashboardSnapshotRoute(req);

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(mocks.readOwnerOrders).not.toHaveBeenCalled();
    expect(mocks.readBatchRecommendations).not.toHaveBeenCalled();
    expect(mocks.readLostBatchAlerts).not.toHaveBeenCalled();
    expect(mocks.computeMonthlyUsage).not.toHaveBeenCalled();
    expect(mocks.readPendingReturnOrderIds).toHaveBeenCalledTimes(1);

    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.data.pendingReturnIds).toEqual(['ret-9']);
  });
});

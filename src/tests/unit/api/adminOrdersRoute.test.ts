import { describe, it, expect, beforeEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const hoisted = vi.hoisted(() => ({
  verifyAdminSession: vi.fn(),
  readOwnerOrders: vi.fn(),
  readCancelledOrders: vi.fn(),
  readCompletedOrders: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: hoisted.verifyAdminSession,
}));

vi.mock('@/lib/ownerOrdersRead', () => ({
  readOwnerOrders: hoisted.readOwnerOrders,
}));

vi.mock('@/lib/cancelledOrdersRead', () => ({
  readCancelledOrders: hoisted.readCancelledOrders,
}));

vi.mock('@/lib/completedOrdersRead', () => ({
  readCompletedOrders: hoisted.readCompletedOrders,
}));

import { GET } from '@/app/api/admin/orders/route';

function makeRequest(query = ''): NextRequest {
  const suffix = query ? `?${query}` : '';
  return new NextRequest(`http://localhost/api/admin/orders${suffix}`, {
    method: 'GET',
  });
}

describe('GET /api/admin/orders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.verifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
    hoisted.readOwnerOrders.mockResolvedValue({ success: true, data: [] });
    hoisted.readCancelledOrders.mockResolvedValue({
      success: true,
      data: {
        orders: [],
        linkedOrder: null,
        highlightedId: null,
        returns: {},
        query: '',
        page: 1,
        nextPage: null,
      },
    });
    hoisted.readCompletedOrders.mockResolvedValue({
      success: true,
      data: {
        orders: [],
        query: '',
        page: 1,
        nextPage: null,
      },
    });
  });

  it('returns 401 across all views with no-store when admin session is missing or invalid', async () => {
    hoisted.verifyAdminSession.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

    const res = await GET(makeRequest('view=all&q=Asha'));

    expect(res.status).toBe(401);
    expect(res.headers.get('Cache-Control')).toBe('no-store');

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({ success: false, error: 'Unauthorized' });
    expect(hoisted.readOwnerOrders).not.toHaveBeenCalled();
  });

  it('passes status, q, and since query params to the shared reader and returns 200 payload', async () => {
    const sampleRows = [{ id: 'order-1', order_status: 'ready' }];
    hoisted.readOwnerOrders.mockResolvedValueOnce({ success: true, data: sampleRows });

    const res = await GET(
      makeRequest('status=ready&q=Riya&since=2026-12-07T09%3A59%3A00.000Z'),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({ success: true, data: sampleRows });
    expect(hoisted.readOwnerOrders).toHaveBeenCalledTimes(1);
    expect(hoisted.readOwnerOrders).toHaveBeenCalledWith({
      statusFilter: 'ready',
      query: 'Riya',
      updatedSince: '2026-12-07T09:59:00.000Z',
    });
  });

  it('omits empty query params when calling the shared reader', async () => {
    const res = await GET(makeRequest('q='));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({ success: true, data: [] });
    expect(hoisted.readOwnerOrders).toHaveBeenCalledWith({
      statusFilter: undefined,
      query: undefined,
      updatedSince: undefined,
    });
  });

  it('returns 500 without leaking DB internals when readOwnerOrders fails', async () => {
    hoisted.readOwnerOrders.mockResolvedValueOnce({
      success: false,
      error: 'relation "orders" does not exist at character 15',
    });

    const res = await GET(makeRequest());

    expect(res.status).toBe(500);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body.success).toBe(false);
    expect(body.error).toBe('Failed to load orders');
    expect(body.error).not.toContain('relation');
  });

  it('returns 500 without leaking stack/error details when readOwnerOrders throws', async () => {
    hoisted.readOwnerOrders.mockRejectedValueOnce(new Error('secret connection string leaked'));

    const res = await GET(makeRequest());

    expect(res.status).toBe(500);
    const body = (await res.json()) as { success: boolean; error: string };
    expect(body).toEqual({ success: false, error: 'Failed to load orders' });
  });

  it('routes ?view=cancelled to readCancelledOrders using cancelled_q (not q) plus page, order, orderId, today', async () => {
    const cancelledPayload = {
      orders: [{ id: 'cancel-1', friendly_id: 'G4B-42' }],
      linkedOrder: null,
      highlightedId: 'cancel-1',
      returns: {},
      query: 'Asha',
      page: 2,
      nextPage: null,
    };
    hoisted.readCancelledOrders.mockResolvedValueOnce({ success: true, data: cancelledPayload });

    const res = await GET(
      makeRequest(
        'view=cancelled&cancelled_q=Asha&q=Other&page=2&order=G4B-42&orderId=cancel-1&today=1',
      ),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({ success: true, data: cancelledPayload });
    expect(hoisted.readOwnerOrders).not.toHaveBeenCalled();
    expect(hoisted.readCompletedOrders).not.toHaveBeenCalled();
    expect(hoisted.readCancelledOrders).toHaveBeenCalledWith({
      query: 'Asha',
      page: '2',
      order: 'G4B-42',
      orderId: 'cancel-1',
      today: true,
    });
  });

  it('keeps the cancelled search separate: a bare q never cross-filters the cancelled view', async () => {
    hoisted.readCancelledOrders.mockResolvedValueOnce({
      success: true,
      data: {
        orders: [],
        linkedOrder: null,
        highlightedId: null,
        returns: {},
        query: '',
        page: 1,
        nextPage: null,
      },
    });

    const res = await GET(makeRequest('view=cancelled&q=Asha&page=1'));

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(hoisted.readCancelledOrders).toHaveBeenCalledWith({
      query: undefined,
      page: '1',
      order: undefined,
      orderId: undefined,
      today: undefined,
    });
  });

  it('returns 500 without leaking DB internals when readCancelledOrders fails', async () => {
    hoisted.readCancelledOrders.mockResolvedValueOnce({
      success: false,
      error: 'Could not load cancelled orders',
    });

    const res = await GET(makeRequest('view=cancelled'));

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ success: false, error: 'Failed to load orders' });
  });

  it('routes ?view=completed to All Orders readCompletedOrders with q, page, start, end', async () => {
    const completedPayload = {
      orders: [{ id: 'delivered-1', friendly_id: 'ORD-42', auto_completed_at: null }],
      query: 'Asha',
      page: 2,
      nextPage: null,
      start: '2026-12-01',
      end: '2026-12-07',
    };
    hoisted.readCompletedOrders.mockResolvedValueOnce({ success: true, data: completedPayload });

    const res = await GET(
      makeRequest('view=completed&q=Asha&page=2&start=2026-12-01&end=2026-12-07'),
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    await expect(res.json()).resolves.toEqual({ success: true, data: completedPayload });
    expect(hoisted.readOwnerOrders).not.toHaveBeenCalled();
    expect(hoisted.readCancelledOrders).not.toHaveBeenCalled();
    expect(hoisted.readCompletedOrders).toHaveBeenCalledWith({
      query: 'Asha',
      page: '2',
      start: '2026-12-01',
      end: '2026-12-07',
    });
  });

  it('routes ?view=all to the same All Orders read with q, page, start, end', async () => {
    hoisted.readCompletedOrders.mockResolvedValueOnce({
      success: true,
      data: { orders: [], query: 'Riya', page: 1, nextPage: null },
    });

    const res = await GET(makeRequest('view=all&q=Riya&page=1&start=2026-12-02&end=2026-12-08'));

    expect(res.status).toBe(200);
    expect(res.headers.get('Cache-Control')).toBe('no-store');
    expect(hoisted.readCompletedOrders).toHaveBeenCalledWith({
      query: 'Riya',
      page: '1',
      start: '2026-12-02',
      end: '2026-12-08',
    });
    expect(hoisted.readOwnerOrders).not.toHaveBeenCalled();
    expect(hoisted.readCancelledOrders).not.toHaveBeenCalled();
  });

  it('omits absent start/end when reading All Orders', async () => {
    hoisted.readCompletedOrders.mockResolvedValueOnce({
      success: true,
      data: { orders: [], query: '', page: 1, nextPage: null },
    });

    await GET(makeRequest('view=completed'));

    expect(hoisted.readCompletedOrders).toHaveBeenCalledWith({
      query: undefined,
      page: undefined,
      start: undefined,
      end: undefined,
    });
  });

  it('returns 500 without leaking DB internals when readCompletedOrders fails', async () => {
    hoisted.readCompletedOrders.mockResolvedValueOnce({
      success: false,
      error: 'Could not load completed orders',
    });

    const res = await GET(makeRequest('view=completed'));

    expect(res.status).toBe(500);
    await expect(res.json()).resolves.toEqual({ success: false, error: 'Failed to load orders' });
  });
});

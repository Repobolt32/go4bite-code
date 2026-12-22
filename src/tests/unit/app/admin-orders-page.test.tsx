import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render } from '@testing-library/react';

const mocks = vi.hoisted(() => ({
  verifyAdminSession: vi.fn(),
  redirect: vi.fn(),
  from: vi.fn(),
  ownerClient: vi.fn(() => null),
  readCancelledOrders: vi.fn(),
  readCompletedOrders: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({ verifyAdminSession: mocks.verifyAdminSession }));
vi.mock('next/navigation', () => ({ redirect: mocks.redirect }));
vi.mock('@/lib/supabaseAdmin', () => ({ supabaseAdmin: { from: mocks.from } }));
vi.mock('@/components/owner/OwnerDashboardClient', () => ({ default: mocks.ownerClient }));
vi.mock('@/lib/cancelledOrdersRead', async () => {
  const actual = await vi.importActual<typeof import('@/lib/cancelledOrdersRead')>(
    '@/lib/cancelledOrdersRead',
  );
  return {
    ...actual,
    readCancelledOrders: mocks.readCancelledOrders,
  };
});

vi.mock('@/lib/completedOrdersRead', async () => {
  const actual = await vi.importActual<typeof import('@/lib/completedOrdersRead')>(
    '@/lib/completedOrdersRead',
  );
  return {
    ...actual,
    readCompletedOrders: mocks.readCompletedOrders,
  };
});

import AdminOrdersPage from '@/app/admin/orders/page';
import { OWNER_ORDER_COLUMNS } from '@/lib/ownerOrderColumns';
import { CANCEL_FREE_WINDOW_SECONDS } from '@/lib/cancellation';

class RedirectError extends Error {
  constructor(public href: string) {
    super(`NEXT_REDIRECT:${href}`);
  }
}

type QueryResult = { data?: unknown; error?: { message: string } | null };

type QueryCall = [method: string, ...args: unknown[]];

interface QueryRecorder {
  builder: Record<string, unknown>;
  calls: QueryCall[];
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createQueryRecorder(result: QueryResult | Promise<QueryResult>): QueryRecorder {
  const calls: QueryCall[] = [];
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'or', 'order', 'limit', 'single']) {
    builder[method] = (...args: unknown[]) => {
      calls.push([method, ...args]);
      return builder;
    };
  }
  builder.then = (
    onFulfilled: (value: QueryResult) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => {
    calls.push(['then']);
    return Promise.resolve(result).then(onFulfilled, onRejected);
  };
  return { builder, calls };
}

async function flushMicrotasks(ticks = 10) {
  for (let i = 0; i < ticks; i += 1) {
    await Promise.resolve();
  }
}

async function flushUntil(predicate: () => boolean, maxTicks = 50) {
  for (let i = 0; i < maxTicks; i += 1) {
    if (predicate()) return;
    await Promise.resolve();
  }
}

function capturedProps() {
  expect(mocks.ownerClient).toHaveBeenCalled();
  return mocks.ownerClient.mock.calls[0][0] as {
    initialOrders: Array<{ id: string; items: unknown }>;
    initialOnlineStatus: boolean;
    initialCancelledData?: {
      orders: Array<{ id: string }>;
      linkedOrder: { id: string } | null;
      highlightedId: string | null;
      query: string;
    };
    initialCompletedData?: {
      orders: Array<{ id: string }>;
      query: string;
      page: number;
      nextPage: number | null;
    };
  };
}

describe('/admin/orders page data loader', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));
    mocks.redirect.mockImplementation((href: string) => {
      throw new RedirectError(href);
    });
    mocks.verifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
    mocks.readCancelledOrders.mockResolvedValue({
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
    mocks.readCompletedOrders.mockResolvedValue({
      success: true,
      data: {
        orders: [],
        query: '',
        page: 1,
        nextPage: null,
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('redirects an unauthenticated visitor to login before any data query', async () => {
    mocks.verifyAdminSession.mockResolvedValue({ success: false, error: 'Unauthorized' });

    await expect(
      AdminOrdersPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/login');

    expect(mocks.redirect).toHaveBeenCalledWith('/admin/login');
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('redirects a non-admin session to login before any data query', async () => {
    mocks.verifyAdminSession.mockResolvedValue({ success: true, session: { role: 'rider' } });

    await expect(
      AdminOrdersPage({ searchParams: Promise.resolve({}) }),
    ).rejects.toThrow('NEXT_REDIRECT:/admin/login');

    expect(mocks.redirect).toHaveBeenCalledWith('/admin/login');
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('runs auth first and queries orders and the delivery setting concurrently after auth', async () => {
    const auth = createDeferred<{ success: boolean; session?: { role: string } }>();
    mocks.verifyAdminSession.mockReturnValue(auth.promise);

    const ordersResult = createDeferred<QueryResult>();
    const settingsResult = createDeferred<QueryResult>();
    const queries: QueryRecorder[] = [];
    mocks.from.mockImplementation((table: string) => {
      const query = createQueryRecorder(
        table === 'orders' ? ordersResult.promise : settingsResult.promise,
      );
      queries.push(query);
      return query.builder;
    });

    let settled = false;
    const pagePromise = AdminOrdersPage({ searchParams: Promise.resolve({}) }).then((page) => {
      settled = true;
      return page;
    });

    await flushMicrotasks();
    expect(mocks.from).not.toHaveBeenCalled();

    auth.resolve({ success: true, session: { role: 'admin' } });
    await flushUntil(() => {
      const orders = queries.find((q) => q.calls.some((c) => c[0] === 'limit'));
      const settings = queries.find((q) => q.calls.some((c) => c[0] === 'single'));
      return Boolean(
        orders?.calls.some((c) => c[0] === 'then') &&
        settings?.calls.some((c) => c[0] === 'then'),
      );
    });

    const ordersQuery = queries.find((q) => q.calls.some((c) => c[0] === 'limit'));
    const settingsQuery = queries.find((q) => q.calls.some((c) => c[0] === 'single'));
    expect(ordersQuery).toBeDefined();
    expect(settingsQuery).toBeDefined();
    expect(ordersQuery!.calls.some((c) => c[0] === 'then')).toBe(true);
    expect(settingsQuery!.calls.some((c) => c[0] === 'then')).toBe(true);
    expect(settled).toBe(false);

    // Neither result has resolved yet, so both queries are in flight together.
    settingsResult.resolve({ data: { delivery_enabled: false }, error: null });
    await flushMicrotasks();
    expect(settled).toBe(false);

    ordersResult.resolve({ data: [], error: null });
    const page = await pagePromise;
    expect(settled).toBe(true);

    render(page);
    expect(capturedProps().initialOnlineStatus).toBe(false);
  });

  it('returns the same filtered, ordered orders and delivery status, with the same DB payloads', async () => {
    const nowMs = Date.now();
    const windowMs = CANCEL_FREE_WINDOW_SECONDS * 1000;
    const createdAscending = {
      delivered: new Date(nowMs - windowMs - 120_000).toISOString(),
      released: new Date(nowMs - windowMs - 60_000).toISOString(),
      held: new Date(nowMs - Math.floor(windowMs / 2)).toISOString(),
    };
    const rows = [
      {
        id: 'ord-confirmed-held',
        order_status: 'confirmed',
        payment_method: 'cod',
        created_at: createdAscending.held,
        items: '[]',
      },
      {
        id: 'ord-confirmed-released',
        order_status: 'confirmed',
        payment_method: 'cod',
        created_at: createdAscending.released,
        items: '[]',
      },
      {
        id: 'ord-delivered',
        order_status: 'delivered',
        payment_method: 'cod',
        created_at: createdAscending.delivered,
        customer_name: 'Asha',
        items: '[{"name":"Dosa","quantity":2,"price":80}]',
      },
    ];

    const queries = new Map<string, QueryRecorder>();
    mocks.from.mockImplementation((table: string) => {
      const result =
        table === 'orders'
          ? { data: rows, error: null }
          : { data: { delivery_enabled: false }, error: null };
      const query = createQueryRecorder(result);
      queries.set(table, query);
      return query.builder;
    });

    const page = await AdminOrdersPage({ searchParams: Promise.resolve({}) });
    render(page);

    const props = capturedProps();
    expect(props.initialOnlineStatus).toBe(false);
    const expectedIds =
      CANCEL_FREE_WINDOW_SECONDS > 0
        ? ['ord-confirmed-released', 'ord-delivered']
        : ['ord-confirmed-held', 'ord-confirmed-released', 'ord-delivered'];
    expect(props.initialOrders.map((order) => order.id)).toEqual(expectedIds);
    const deliveredOrder = props.initialOrders.find((order) => order.id === 'ord-delivered');
    expect(deliveredOrder?.items).toEqual([{ name: 'Dosa', quantity: 2, price: 80 }]);

    expect(mocks.from).toHaveBeenCalledTimes(2);
    expect(new Set(mocks.from.mock.calls.map((call) => call[0]))).toEqual(
      new Set(['orders', 'app_settings']),
    );

    const ordersQuery = queries.get('orders');
    expect(ordersQuery).toBeDefined();
    expect(ordersQuery!.calls).toContainEqual(['select', OWNER_ORDER_COLUMNS]);
    expect(ordersQuery!.calls).toContainEqual(['order', 'created_at', { ascending: false }]);
    expect(ordersQuery!.calls).toContainEqual(['limit', 50]);
    expect(ordersQuery!.calls.some((call) => call[0] === 'or')).toBe(false);

    const settingsQuery = queries.get('app_settings');
    expect(settingsQuery).toBeDefined();
    expect(settingsQuery!.calls).toContainEqual(['select', 'delivery_enabled']);
    expect(settingsQuery!.calls).toContainEqual(['eq', 'id', 'global']);
    expect(settingsQuery!.calls).toContainEqual(['single']);
  });

  it('applies the sanitized search clause and keeps the newest-first 50-row window', async () => {
    const queries = new Map<string, QueryRecorder>();
    mocks.from.mockImplementation((table: string) => {
      const result =
        table === 'orders'
          ? { data: [{ id: 'ord-search', order_status: 'delivered', items: '[]' }], error: null }
          : { data: { delivery_enabled: true }, error: null };
      const query = createQueryRecorder(result);
      queries.set(table, query);
      return query.builder;
    });

    const page = await AdminOrdersPage({
      searchParams: Promise.resolve({ q: ' 999,(744 ' }),
    });
    render(page);

    expect(capturedProps().initialOrders.map((order) => order.id)).toEqual(['ord-search']);
    expect(capturedProps().initialOnlineStatus).toBe(true);

    const ordersQuery = queries.get('orders');
    expect(ordersQuery).toBeDefined();
    expect(ordersQuery!.calls).toContainEqual([
      'or',
      'customer_phone.ilike.%999744%,customer_name.ilike.%999744%,friendly_id.ilike.%999744%',
    ]);
    expect(ordersQuery!.calls).toContainEqual(['order', 'created_at', { ascending: false }]);
    expect(ordersQuery!.calls).toContainEqual(['limit', 50]);
  });

  it('logs search errors and falls back to online when delivery_enabled is absent', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mocks.from.mockImplementation((table: string) => {
      const result =
        table === 'orders'
          ? { data: null, error: { message: 'search failed' } }
          : { data: { delivery_enabled: null }, error: null };
      return createQueryRecorder(result).builder;
    });

    const page = await AdminOrdersPage({
      searchParams: Promise.resolve({ q: 'Asha' }),
    });
    render(page);

    expect(errorSpy).toHaveBeenCalledWith('Search error:', { message: 'search failed' });
    expect(capturedProps().initialOrders).toEqual([]);
    expect(capturedProps().initialOnlineStatus).toBe(true);
  });

  it('SSR-loads initial cancelled page and deep-link params concurrently and passes initialCancelledData', async () => {
    const cancelledPayload = {
      orders: [{ id: 'cancel-1' }],
      linkedOrder: { id: 'cancel-old' },
      highlightedId: 'cancel-old',
      returns: {},
      query: 'Asha',
      page: 1,
      nextPage: null,
    };
    mocks.readCancelledOrders.mockResolvedValueOnce({
      success: true,
      data: cancelledPayload,
    });
    mocks.from.mockImplementation((table: string) => {
      const result =
        table === 'orders'
          ? { data: [], error: null }
          : { data: { delivery_enabled: true }, error: null };
      return createQueryRecorder(result).builder;
    });

    const page = await AdminOrdersPage({
      searchParams: Promise.resolve({
        q: 'Asha',
        view: 'cancelled',
        order: 'G4B-005',
        orderId: 'cancel-old',
        page: '1',
      }),
    });
    render(page);

    expect(mocks.readCancelledOrders).toHaveBeenCalledWith({
      query: 'Asha',
      page: '1',
      order: 'G4B-005',
      orderId: 'cancel-old',
    });
    expect(capturedProps().initialCancelledData).toEqual(cancelledPayload);
  });

  it('falls back to an empty cancelled page when readCancelledOrders fails', async () => {
    mocks.readCancelledOrders.mockResolvedValueOnce({
      success: false,
      error: 'Could not load cancelled orders',
    });
    mocks.from.mockImplementation((table: string) => {
      const result =
        table === 'orders'
          ? { data: [], error: null }
          : { data: { delivery_enabled: true }, error: null };
      return createQueryRecorder(result).builder;
    });

    const page = await AdminOrdersPage({
      searchParams: Promise.resolve({ q: 'Asha' }),
    });
    render(page);

    expect(capturedProps().initialCancelledData).toEqual({
      orders: [],
      linkedOrder: null,
      highlightedId: null,
      returns: {},
      query: 'Asha',
      page: 1,
      nextPage: null,
    });
    expect(mocks.readCompletedOrders).not.toHaveBeenCalled();
    expect(capturedProps().initialCompletedData).toBeUndefined();
  });

  it('does not query completed orders SSR on default load or ?view=cancelled', async () => {
    mocks.from.mockImplementation((table: string) => {
      const result =
        table === 'orders'
          ? { data: [], error: null }
          : { data: { delivery_enabled: true }, error: null };
      return createQueryRecorder(result).builder;
    });

    const page = await AdminOrdersPage({
      searchParams: Promise.resolve({ view: 'cancelled', q: 'Asha' }),
    });
    render(page);

    expect(mocks.readCompletedOrders).not.toHaveBeenCalled();
    expect(capturedProps().initialCompletedData).toBeUndefined();
  });

  it('SSR-loads initial completed page concurrently when ?view=completed and passes initialCompletedData', async () => {
    const completedPayload = {
      orders: [{ id: 'del-1', friendly_id: 'ORD-009', auto_completed_at: null }],
      query: 'Asha',
      page: 2,
      nextPage: null,
    };
    mocks.readCompletedOrders.mockResolvedValueOnce({
      success: true,
      data: completedPayload,
    });
    mocks.from.mockImplementation((table: string) => {
      const result =
        table === 'orders'
          ? { data: [], error: null }
          : { data: { delivery_enabled: true }, error: null };
      return createQueryRecorder(result).builder;
    });

    const page = await AdminOrdersPage({
      searchParams: Promise.resolve({
        view: 'completed',
        q: 'Asha',
        page: '2',
      }),
    });
    render(page);

    expect(mocks.readCompletedOrders).toHaveBeenCalledWith({
      query: 'Asha',
      page: '2',
    });
    expect(capturedProps().initialCompletedData).toEqual(completedPayload);
  });

  it('falls back to an empty completed page when readCompletedOrders fails on ?view=completed', async () => {
    mocks.readCompletedOrders.mockResolvedValueOnce({
      success: false,
      error: 'Could not load completed orders',
    });
    mocks.from.mockImplementation((table: string) => {
      const result =
        table === 'orders'
          ? { data: [], error: null }
          : { data: { delivery_enabled: true }, error: null };
      return createQueryRecorder(result).builder;
    });

    const page = await AdminOrdersPage({
      searchParams: Promise.resolve({ view: 'completed', q: 'Asha' }),
    });
    render(page);

    expect(capturedProps().initialCompletedData).toEqual({
      orders: [],
      query: 'Asha',
      page: 1,
      nextPage: null,
    });
  });
});

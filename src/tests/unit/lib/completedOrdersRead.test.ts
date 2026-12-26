// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  loggerError: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.from },
}));

vi.mock('@/lib/logger', () => ({
  logger: { error: mocks.loggerError, warn: vi.fn(), log: vi.fn() },
}));

import {
  ALL_ORDERS_PAGE_SIZE,
  COMPLETED_ORDER_COLUMNS,
  createEmptyCompletedOrdersPage,
  readCompletedOrders,
} from '@/lib/completedOrdersRead';

type QueryResult = { data?: unknown; error?: { message: string } | null };

interface RecordedQuery {
  calls: Array<[string, ...unknown[]]>;
  builder: Record<string, unknown>;
}

function makeQuery(result: QueryResult): RecordedQuery {
  const calls: Array<[string, ...unknown[]]> = [];
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'is', 'in', 'gte', 'lt', 'or', 'order', 'range']) {
    builder[method] = (...args: unknown[]) => {
      calls.push([method, ...args]);
      return builder;
    };
  }
  builder.overrideTypes = () => builder;
  builder.then = (
    onFulfilled: (value: QueryResult) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => Promise.resolve(result).then(onFulfilled, onRejected);
  return { calls, builder };
}

function makeCompletedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    friendly_id: 'ORD-101',
    order_status: 'delivered',
    created_at: '2026-12-21T09:00:00.000Z',
    delivered_at: '2026-12-21T09:35:00.000Z',
    auto_completed_at: null,
    customer_name: 'Asha',
    customer_phone: '9876543210',
    delivery_address: '10 Main Road',
    items: JSON.stringify([{ id: 'm1', name: 'Dosa', quantity: 2, price: 80 }]),
    total_amount: 200,
    payment_method: 'online',
    payment_status: 'paid',
    refund_status: null,
    refunded_amount: null,
    cancelled_by: null,
    cancellation_refund_amount: null,
    cancellation_stage: null,
    rider_id: '22222222-2222-4222-8222-222222222222',
    rider_phone: '9111111111',
    manual_dispatch: false,
    delivery_override_at: null,
    ...overrides,
  };
}

function makeReturnRow(overrides: Record<string, unknown> = {}) {
  return {
    order_id: '11111111-1111-4111-8111-111111111111',
    status: 'returned',
    created_at: '2026-12-21T09:10:00.000Z',
    confirmed_by: 'owner',
    handed_back_at: '2026-12-21T09:20:00.000Z',
    force_closed_at: null,
    penalty_amount: 0,
    penalty_reason: null,
    ...overrides,
  };
}

function idFor(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

describe('readCompletedOrders (All Orders)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T10:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exports the 15-row All Orders page size and explicit columns including refund fields', () => {
    expect(ALL_ORDERS_PAGE_SIZE).toBe(15);
    expect(COMPLETED_ORDER_COLUMNS).not.toContain('*');
    expect(COMPLETED_ORDER_COLUMNS).not.toContain('route_polyline');
    expect(COMPLETED_ORDER_COLUMNS).not.toContain('delivery_code_encrypted');
    expect(COMPLETED_ORDER_COLUMNS).not.toContain('riders(');
    expect(COMPLETED_ORDER_COLUMNS).toContain('auto_completed_at');
    expect(COMPLETED_ORDER_COLUMNS).toContain('refund_status');
    expect(COMPLETED_ORDER_COLUMNS).toContain('refunded_amount');
    expect(COMPLETED_ORDER_COLUMNS).toContain('cancelled_by');
    expect(COMPLETED_ORDER_COLUMNS).toContain('cancellation_refund_amount');
    expect(COMPLETED_ORDER_COLUMNS).toContain('cancellation_stage');
  });

  it('returns delivered rows newest placed first, 15/page with a 16th row signal and default last-7-IST-day bounds', async () => {
    const rows = Array.from({ length: 16 }, (_, i) =>
      makeCompletedRow({
        id: idFor(i + 1),
        friendly_id: `ORD-${100 + i}`,
        created_at: new Date(Date.UTC(2026, 11, 21, 9, 0, 60 - i)).toISOString(),
        auto_completed_at: i === 0 ? '2026-12-21T10:00:00.000Z' : null,
      }),
    );
    const ordersQuery = makeQuery({ data: rows, error: null });
    const ridersQuery = makeQuery({
      data: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Ravi', phone: '9111111111' }],
      error: null,
    });
    mocks.from.mockImplementation((table: string) =>
      table === 'riders' ? ridersQuery.builder : ordersQuery.builder,
    );

    const res = await readCompletedOrders({});

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.orders).toHaveLength(15);
    expect(res.data.page).toBe(1);
    expect(res.data.nextPage).toBe(2);
    expect(res.data.start).toBe('2026-12-15');
    expect(res.data.end).toBe('2026-12-21');
    expect(res.data.query).toBe('');
    expect(res.data.orders[0].auto_completed_at).toBe('2026-12-21T10:00:00.000Z');
    expect(res.data.orders[0].items).toEqual([{ id: 'm1', name: 'Dosa', quantity: 2, price: 80 }]);
    expect(res.data.orders[0].riders).toEqual({ name: 'Ravi', phone: '9111111111' });

    expect(ordersQuery.calls).toContainEqual(['select', COMPLETED_ORDER_COLUMNS]);
    expect(ordersQuery.calls).toContainEqual(['in', 'order_status', ['delivered', 'cancelled']]);
    expect(ordersQuery.calls).toContainEqual(['is', 'deleted_at', null]);
    expect(ordersQuery.calls).toContainEqual(['gte', 'created_at', '2026-12-14T18:30:00.000Z']);
    expect(ordersQuery.calls).toContainEqual(['lt', 'created_at', '2026-12-21T18:30:00.000Z']);
    expect(ordersQuery.calls).toContainEqual([
      'order',
      'created_at',
      { ascending: false, nullsFirst: false },
    ]);
    expect(ordersQuery.calls).toContainEqual(['order', 'id', { ascending: false }]);
    expect(ordersQuery.calls).toContainEqual(['range', 0, 15]);
  });

  it('pages by 15 rows on page 2 and reports nextPage using the extra matched row', async () => {
    const rows = Array.from({ length: 16 }, (_, i) =>
      makeCompletedRow({
        id: idFor(15 + i + 1),
        created_at: new Date(Date.UTC(2026, 11, 1, 9, 0, 60 - i)).toISOString(),
      }),
    );
    const ordersQuery = makeQuery({ data: rows, error: null });
    const ridersQuery = makeQuery({ data: [], error: null });
    mocks.from.mockImplementation((table: string) =>
      table === 'riders' ? ridersQuery.builder : ordersQuery.builder,
    );

    const res = await readCompletedOrders({
      page: '2',
      start: '2026-12-01',
      end: '2026-12-07',
    });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.orders).toHaveLength(15);
    expect(res.data.page).toBe(2);
    expect(res.data.nextPage).toBe(3);
    expect(res.data.start).toBe('2026-12-01');
    expect(res.data.end).toBe('2026-12-07');
    // Page 2 scans raw membership from the start rather than offsetting over raw rows.
    expect(ordersQuery.calls).toContainEqual(['range', 0, 15]);
    expect(ordersQuery.calls).toContainEqual(['range', 16, 215]);
    expect(ordersQuery.calls).not.toContainEqual(['range', 15, 30]);
    expect(ordersQuery.calls).toContainEqual(['gte', 'created_at', '2026-11-30T18:30:00.000Z']);
    expect(ordersQuery.calls).toContainEqual(['lt', 'created_at', '2026-12-07T18:30:00.000Z']);
  });

  it('returns only delivered plus settled cancelled rows and excludes every unresolved cancelled state', async () => {
    const delivered = makeCompletedRow({ id: idFor(1), order_status: 'delivered' });
    const settledCod = makeCompletedRow({
      id: idFor(2),
      order_status: 'cancelled',
      payment_method: 'cod',
      payment_status: 'pending',
      cancellation_refund_amount: 0,
      delivered_at: null,
      rider_id: null,
    });
    const settledRefunded = makeCompletedRow({
      id: idFor(3),
      order_status: 'cancelled',
      payment_method: 'online',
      payment_status: 'refunded',
      refund_status: 'refunded',
      refunded_amount: 180,
      cancellation_refund_amount: 180,
      delivered_at: null,
      rider_id: null,
    });
    const pendingReturn = makeCompletedRow({
      id: idFor(4),
      order_status: 'cancelled',
      payment_method: 'cod',
      cancellation_refund_amount: 0,
      delivered_at: null,
      rider_id: null,
    });
    const queuedRefund = makeCompletedRow({
      id: idFor(5),
      order_status: 'cancelled',
      payment_method: 'online',
      payment_status: 'requires_refund',
      refund_status: null,
      cancellation_refund_amount: 180,
      delivered_at: null,
      rider_id: null,
    });
    const processingRefund = makeCompletedRow({
      id: idFor(6),
      order_status: 'cancelled',
      payment_method: 'online',
      payment_status: 'refund_processing',
      refund_status: null,
      cancellation_refund_amount: 180,
      delivered_at: null,
      rider_id: null,
    });
    const failedRefund = makeCompletedRow({
      id: idFor(7),
      order_status: 'cancelled',
      payment_method: 'online',
      payment_status: 'failed',
      refund_status: null,
      cancellation_refund_amount: 180,
      delivered_at: null,
      rider_id: null,
    });

    const ordersQuery = makeQuery({
      data: [
        delivered,
        settledCod,
        settledRefunded,
        pendingReturn,
        queuedRefund,
        processingRefund,
        failedRefund,
      ],
      error: null,
    });
    const returnsQuery = makeQuery({
      data: [
        makeReturnRow({ order_id: pendingReturn.id, status: 'pending' }),
        makeReturnRow({ order_id: settledCod.id, status: 'force_closed' }),
      ],
      error: null,
    });
    const ridersQuery = makeQuery({ data: [], error: null });
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') return ordersQuery.builder;
      if (table === 'riders') return ridersQuery.builder;
      return returnsQuery.builder;
    });

    const res = await readCompletedOrders({});

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.orders.map((o) => o.id)).toEqual([
      delivered.id,
      settledCod.id,
      settledRefunded.id,
    ]);
    expect(returnsQuery.calls).toContainEqual([
      'in',
      'order_id',
      [settledCod.id, settledRefunded.id, pendingReturn.id, queuedRefund.id, processingRefund.id, failedRefund.id],
    ]);
    expect(res.data.orders[1].cancelled_by).toBeNull();
    expect(res.data.orders[2].refund_status).toBe('refunded');
    expect(res.data.orders[2].refunded_amount).toBe(180);
    expect(res.data.orders[2].cancellation_refund_amount).toBe(180);
  });

  it('backfills past excluded unresolved cancelled rows so a page still fills with 15 matching orders', async () => {
    const candidates = [
      ...Array.from({ length: 7 }, (_, i) =>
        makeCompletedRow({ id: idFor(i + 1), created_at: new Date(Date.UTC(2026, 11, 21, 9, 0, 60 - i)).toISOString() }),
      ),
      makeCompletedRow({
        id: idFor(8),
        order_status: 'cancelled',
        payment_method: 'online',
        payment_status: 'requires_refund',
        cancellation_refund_amount: 100,
        delivered_at: null,
        rider_id: null,
      }),
      ...Array.from({ length: 8 }, (_, i) =>
        makeCompletedRow({ id: idFor(9 + i), created_at: new Date(Date.UTC(2026, 11, 21, 8, 0, 60 - i)).toISOString() }),
      ),
    ]; // 16 candidates, one unresolved cancelled
    const more = [
      makeCompletedRow({ id: idFor(100), created_at: '2026-12-20T09:00:00.000Z' }),
      makeCompletedRow({ id: idFor(101), created_at: '2026-12-20T08:00:00.000Z' }),
    ];
    const ordersQueries = [
      makeQuery({ data: candidates, error: null }),
      makeQuery({ data: more, error: null }),
    ];
    let ordersCall = 0;
    const returnsQuery = makeQuery({ data: [], error: null });
    const ridersQuery = makeQuery({ data: [], error: null });
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') return ordersQueries[ordersCall++].builder;
      if (table === 'riders') return ridersQuery.builder;
      return returnsQuery.builder;
    });

    const res = await readCompletedOrders({});

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(ordersCall).toBe(2);
    expect(res.data.orders).toHaveLength(15);
    expect(res.data.orders.some((o) => o.id === idFor(8))).toBe(false);
    expect(res.data.orders[14].id).toBe(idFor(16));
    expect(res.data.nextPage).toBe(2);
    expect(ordersQueries[0].calls).toContainEqual(['range', 0, 15]);
    expect(ordersQueries[1].calls).toContainEqual(['range', 16, 215]);
  });

  it('falls back to the default 7-day IST range for malformed or out-of-range dates', async () => {
    const ordersQuery = makeQuery({ data: [], error: null });
    const ridersQuery = makeQuery({ data: [], error: null });
    mocks.from.mockImplementation((table: string) =>
      table === 'riders' ? ridersQuery.builder : ordersQuery.builder,
    );

    const malformed = await readCompletedOrders({ start: 'not-a-date', end: '2026-12-20' });
    expect(malformed.success).toBe(true);
    if (!malformed.success) return;
    expect(malformed.data.start).toBe('2026-12-15');
    expect(malformed.data.end).toBe('2026-12-21');

    const future = await readCompletedOrders({ start: '2026-12-15', end: '2026-12-30' });
    expect(future.success).toBe(true);
    if (!future.success) return;
    expect(future.data.start).toBe('2026-12-15');
    expect(future.data.end).toBe('2026-12-21');
  });

  it('applies sanitized server-side ?q= search across phone, customer name, and friendly_id', async () => {
    const ordersQuery = makeQuery({ data: [], error: null });
    const ridersQuery = makeQuery({ data: [], error: null });
    mocks.from.mockImplementation((table: string) =>
      table === 'riders' ? ridersQuery.builder : ordersQuery.builder,
    );

    const res = await readCompletedOrders({ query: ' 987,(654 ' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.query).toBe('987654');
    expect(ordersQuery.calls).toContainEqual([
      'or',
      'customer_phone.ilike.%987654%,customer_name.ilike.%987654%,friendly_id.ilike.%987654%',
    ]);
  });

  it('skips querying riders when rows have no rider_id and defaults invalid page numbers to 1', async () => {
    const ordersQuery = makeQuery({
      data: [
        makeCompletedRow({
          rider_id: null,
          rider_phone: null,
        }),
      ],
      error: null,
    });
    mocks.from.mockReturnValue(ordersQuery.builder);

    const res = await readCompletedOrders({ page: '-3' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(mocks.from).not.toHaveBeenCalledWith('riders');
    expect(ordersQuery.calls).toContainEqual(['range', 0, 15]);
    expect(res.data.page).toBe(1);
    expect(res.data.nextPage).toBeNull();
    expect(res.data.orders[0].riders).toBeNull();
  });

  it('masks DB errors without leaking schema details', async () => {
    const ordersQuery = makeQuery({
      data: null,
      error: { message: 'relation "orders" does not exist' },
    });
    mocks.from.mockReturnValue(ordersQuery.builder);

    const res = await readCompletedOrders();

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error).toBe('Could not load completed orders');
    expect(mocks.loggerError).toHaveBeenCalled();
  });

  it('createEmptyCompletedOrdersPage returns an empty page shape with optional range', () => {
    expect(createEmptyCompletedOrdersPage('Asha')).toEqual({
      orders: [],
      query: 'Asha',
      page: 1,
      nextPage: null,
    });
    expect(createEmptyCompletedOrdersPage('Asha', '2026-12-01', '2026-12-07')).toEqual({
      orders: [],
      query: 'Asha',
      page: 1,
      nextPage: null,
      start: '2026-12-01',
      end: '2026-12-07',
    });
  });
});

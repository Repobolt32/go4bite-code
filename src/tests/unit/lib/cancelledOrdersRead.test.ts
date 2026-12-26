// @vitest-environment node
import { describe, it, expect, vi, beforeEach } from 'vitest';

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
  CANCELLED_FETCH_CHUNK_SIZE,
  CANCELLED_ORDER_COLUMNS,
  CANCELLED_SEARCH_PAGE_SIZE,
  createEmptyCancelledOrdersPage,
  isPendingReturn,
  isSettledCancelledOrder,
  isUnresolvedCancelledOrder,
  readCancelledOrders,
} from '@/lib/cancelledOrdersRead';

type QueryResult = { data?: unknown; error?: { message: string } | null };

interface RecordedQuery {
  calls: Array<[string, ...unknown[]]>;
  builder: Record<string, unknown>;
}

function makeQuery(result: QueryResult): RecordedQuery {
  const calls: Array<[string, ...unknown[]]> = [];
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'is', 'gte', 'or', 'order', 'range', 'limit', 'in']) {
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

function makeOrderRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    friendly_id: 'G4B-101',
    order_status: 'cancelled',
    created_at: '2026-12-21T10:00:00.000Z',
    updated_at: '2026-12-21T10:05:00.000Z',
    customer_name: 'Asha',
    customer_phone: '9876543210',
    delivery_address: '10 Main Road',
    items: JSON.stringify([{ id: 'm1', name: 'Dosa', quantity: 2, price: 80 }]),
    total_amount: 200,
    delivery_fee: 30,
    payment_method: 'online',
    payment_status: 'requires_refund',
    refund_status: null,
    refunded_amount: null,
    cancelled_by: 'customer',
    cancel_reason: 'Taking too long',
    customer_help_message: null,
    cancellation_stage: 2,
    cancellation_refund_amount: 150,
    rider_id: null,
    rider_phone: null,
    ...overrides,
  };
}

function makeReturnRow(overrides: Record<string, unknown> = {}) {
  return {
    order_id: '11111111-1111-4111-8111-111111111111',
    status: 'pending',
    created_at: '2026-12-21T10:06:00.000Z',
    confirmed_by: null,
    handed_back_at: null,
    force_closed_at: null,
    penalty_amount: 0,
    penalty_reason: null,
    ...overrides,
  };
}

function idFor(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

describe('cancelled read pure helpers', () => {
  it('isPendingReturn identifies pending return rows only', () => {
    expect(isPendingReturn(null)).toBe(false);
    expect(isPendingReturn(undefined)).toBe(false);
    expect(isPendingReturn({ status: 'pending' })).toBe(true);
    expect(isPendingReturn({ status: 'returned' })).toBe(false);
    expect(isPendingReturn({ status: 'force_closed' })).toBe(false);
  });

  it('treats a pending return as unresolved regardless of payment method', () => {
    expect(
      isUnresolvedCancelledOrder(
        { payment_method: 'cod', payment_status: 'pending', refund_status: null, cancellation_refund_amount: 0 },
        { status: 'pending' },
      ),
    ).toBe(true);
  });

  it('treats online refunds owed and not refunded as unresolved across queued/processing/failed/paid', () => {
    for (const payment_status of [
      'requires_refund',
      'refund_processing',
      'failed',
      'paid',
      'pending',
    ]) {
      expect(
        isUnresolvedCancelledOrder({
          payment_method: 'online',
          payment_status,
          refund_status: null,
          cancellation_refund_amount: 150,
        }),
      ).toBe(true);
    }
    expect(
      isUnresolvedCancelledOrder({
        payment_method: 'upi',
        payment_status: 'requires_refund',
        refund_status: null,
        cancellation_refund_amount: 75,
      }),
    ).toBe(true);
  });

  it('treats refunded online, COD zero-refund, and non-cancelled/deleted rows as settled or not cancelled', () => {
    expect(
      isUnresolvedCancelledOrder({
        payment_method: 'online',
        payment_status: 'refunded',
        refund_status: 'refunded',
        cancellation_refund_amount: 150,
      }),
    ).toBe(false);
    expect(
      isUnresolvedCancelledOrder({
        payment_method: 'online',
        payment_status: 'requires_refund',
        refund_status: 'refunded',
        cancellation_refund_amount: 150,
      }),
    ).toBe(false);
    expect(
      isUnresolvedCancelledOrder({
        payment_method: 'cod',
        payment_status: 'pending',
        refund_status: null,
        cancellation_refund_amount: 0,
      }),
    ).toBe(false);
    expect(
      isUnresolvedCancelledOrder({
        order_status: 'delivered',
        payment_method: 'online',
        payment_status: 'requires_refund',
        refund_status: null,
        cancellation_refund_amount: 150,
      }),
    ).toBe(false);
    expect(
      isUnresolvedCancelledOrder({
        deleted_at: '2026-12-21T10:00:00.000Z',
        payment_method: 'online',
        payment_status: 'requires_refund',
        refund_status: null,
        cancellation_refund_amount: 150,
      }),
    ).toBe(false);
  });

  it('isSettledCancelledOrder is the complement for non-deleted cancelled rows', () => {
    expect(
      isSettledCancelledOrder({
        order_status: 'cancelled',
        payment_method: 'cod',
        payment_status: 'pending',
        refund_status: null,
        cancellation_refund_amount: 0,
      }),
    ).toBe(true);
    expect(
      isSettledCancelledOrder({
        order_status: 'cancelled',
        payment_method: 'online',
        payment_status: 'refunded',
        refund_status: 'refunded',
        cancellation_refund_amount: 150,
      }),
    ).toBe(true);
    expect(
      isSettledCancelledOrder(
        {
          order_status: 'cancelled',
          payment_method: 'online',
          payment_status: 'refunded',
          refund_status: 'refunded',
          cancellation_refund_amount: 150,
        },
        { status: 'pending' },
      ),
    ).toBe(false);
    expect(
      isSettledCancelledOrder({
        order_status: 'cancelled',
        payment_method: 'online',
        payment_status: 'requires_refund',
        refund_status: null,
        cancellation_refund_amount: 150,
      }),
    ).toBe(false);
    expect(
      isSettledCancelledOrder({
        order_status: 'delivered',
        payment_method: 'online',
        payment_status: 'refunded',
        refund_status: 'refunded',
        cancellation_refund_amount: 0,
      }),
    ).toBe(false);
  });
});

describe('readCancelledOrders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('exports a 15-row cancelled search page size and keeps explicit columns/returns', () => {
    expect(CANCELLED_SEARCH_PAGE_SIZE).toBe(15);
    const cols = CANCELLED_ORDER_COLUMNS.split(',').map((c) => c.trim());
    expect(cols).not.toContain('*');
    expect(cols).not.toContain('route_polyline');
    expect(cols).not.toContain('delivery_code_encrypted');
    expect(CANCELLED_ORDER_COLUMNS).not.toContain('riders(');
    expect(cols).toContain('cancellation_refund_amount');
    expect(cols).toContain('payment_status');
    expect(cols).toContain('refund_status');
    expect(cols).toContain('refunded_amount');
  });

  it('defaults to all unresolved cancelled orders (pending return or unsettled owed online refund) with no pagination cap', async () => {
    const pendingReturnOrder = makeOrderRow({
      id: idFor(1),
      created_at: '2026-12-21T10:00:00.000Z',
      payment_method: 'cod',
      payment_status: 'pending',
      refund_status: null,
      cancellation_refund_amount: 0,
    });
    const queuedRefundOrder = makeOrderRow({
      id: idFor(2),
      created_at: '2026-12-21T09:00:00.000Z',
      payment_status: 'requires_refund',
      cancellation_refund_amount: 150,
    });
    const processingRefundOrder = makeOrderRow({
      id: idFor(3),
      created_at: '2026-12-21T08:00:00.000Z',
      payment_status: 'refund_processing',
      cancellation_refund_amount: 150,
    });
    const failedRefundOrder = makeOrderRow({
      id: idFor(4),
      created_at: '2026-12-21T07:00:00.000Z',
      payment_status: 'failed',
      cancellation_refund_amount: 150,
    });
    const refundedOrder = makeOrderRow({
      id: idFor(5),
      created_at: '2026-12-21T06:00:00.000Z',
      payment_status: 'refunded',
      refund_status: 'refunded',
      cancellation_refund_amount: 150,
    });
    const codNoRefundOrder = makeOrderRow({
      id: idFor(6),
      created_at: '2026-12-21T05:00:00.000Z',
      payment_method: 'cod',
      payment_status: 'pending',
      cancellation_refund_amount: 0,
    });
    const returnedOrder = makeOrderRow({
      id: idFor(7),
      created_at: '2026-12-21T04:00:00.000Z',
      payment_method: 'cod',
      payment_status: 'refunded',
      cancellation_refund_amount: 0,
    });

    const rows = [
      pendingReturnOrder,
      queuedRefundOrder,
      processingRefundOrder,
      failedRefundOrder,
      refundedOrder,
      codNoRefundOrder,
      returnedOrder,
    ];

    const ordersQuery = makeQuery({ data: rows, error: null });
    const returnsQuery = makeQuery({
      data: [
        makeReturnRow({ order_id: idFor(1), status: 'pending' }),
        makeReturnRow({ order_id: idFor(7), status: 'returned' }),
        makeReturnRow({ order_id: idFor(6), status: 'force_closed' }),
      ],
      error: null,
    });
    const ridersQuery = makeQuery({ data: [], error: null });

    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') return ordersQuery.builder;
      if (table === 'riders') return ridersQuery.builder;
      return returnsQuery.builder;
    });

    const res = await readCancelledOrders({ page: '4' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.orders.map((o) => o.id)).toEqual([idFor(1), idFor(2), idFor(3), idFor(4)]);
    expect(res.data.page).toBe(1);
    expect(res.data.nextPage).toBeNull();
    expect(res.data.query).toBe('');
    expect(res.data.orders[0].items).toEqual([{ id: 'm1', name: 'Dosa', quantity: 2, price: 80 }]);
    expect(res.data.orders[1].payment_method).toBe('online');
    expect(res.data.orders[1].payment_status).toBe('requires_refund');
    expect(res.data.orders[1].refund_status).toBeNull();
    expect(res.data.orders[1].cancellation_refund_amount).toBe(150);

    expect(ordersQuery.calls).toContainEqual(['eq', 'order_status', 'cancelled']);
    expect(ordersQuery.calls).toContainEqual(['is', 'deleted_at', null]);
    expect(ordersQuery.calls).toContainEqual([
      'order',
      'created_at',
      { ascending: false, nullsFirst: false },
    ]);
    expect(ordersQuery.calls).toContainEqual(['order', 'id', { ascending: false }]);
    expect(ordersQuery.calls).toContainEqual(['range', 0, CANCELLED_FETCH_CHUNK_SIZE - 1]);

    expect(returnsQuery.calls).toContainEqual([
      'select',
      'order_id, status, created_at, confirmed_by, handed_back_at, force_closed_at, penalty_amount, penalty_reason',
    ]);
    expect(res.data.returns[idFor(1)]).toEqual(
      expect.objectContaining({ status: 'pending', created_at: '2026-12-21T10:06:00.000Z' }),
    );
    expect(res.data.returns[idFor(2)]).toBeUndefined();
    expect(Object.keys(res.data.returns).sort()).toEqual([idFor(1)]);
  });

  it('default unresolved read returns more than 15 unresolved rows without a page cap', async () => {
    const rows = Array.from({ length: 20 }, (_, i) =>
      makeOrderRow({
        id: idFor(i + 1),
        created_at: new Date(Date.UTC(2026, 11, 21, 10, 0, i)).toISOString(),
        payment_method: 'cod',
        payment_status: 'pending',
        cancellation_refund_amount: 0,
      }),
    );
    const ordersQuery = makeQuery({ data: rows, error: null });
    const returnsQuery = makeQuery({
      data: rows.map((row) => makeReturnRow({ order_id: row.id, status: 'pending' })),
      error: null,
    });
    mocks.from.mockImplementation((table: string) =>
      table === 'orders' ? ordersQuery.builder : returnsQuery.builder,
    );

    const res = await readCancelledOrders();

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.orders).toHaveLength(20);
    expect(res.data.page).toBe(1);
    expect(res.data.nextPage).toBeNull();
  });

  it('pages through cancelled order chunks until all unresolved orders are collected', async () => {
    const chunkSize = CANCELLED_FETCH_CHUNK_SIZE;
    const firstChunk = Array.from({ length: chunkSize }, (_, i) =>
      makeOrderRow({
        id: idFor(i + 1),
        payment_method: 'cod',
        payment_status: 'refunded',
        cancellation_refund_amount: 0,
      }),
    );
    // Mark two rows in chunk 1 as pending returns so they are unresolved.
    const secondChunk = [
      makeOrderRow({
        id: idFor(chunkSize + 1),
        payment_status: 'requires_refund',
        cancellation_refund_amount: 100,
      }),
      makeOrderRow({
        id: idFor(chunkSize + 2),
        payment_status: 'requires_refund',
        cancellation_refund_amount: 120,
      }),
    ];

    const ordersQueries = [
      makeQuery({ data: firstChunk, error: null }),
      makeQuery({ data: secondChunk, error: null }),
    ];
    let ordersCall = 0;
    const returnsQueries = [
      makeQuery({
        data: [
          makeReturnRow({ order_id: idFor(1), status: 'pending' }),
          makeReturnRow({ order_id: idFor(2), status: 'returned' }),
        ],
        error: null,
      }),
      makeQuery({ data: [], error: null }),
    ];
    let returnsCall = 0;

    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') return ordersQueries[ordersCall++].builder;
      return returnsQueries[returnsCall++].builder;
    });

    const res = await readCancelledOrders();

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.orders.map((o) => o.id)).toEqual([idFor(1), idFor(chunkSize + 1), idFor(chunkSize + 2)]);
    expect(ordersQueries[0].calls).toContainEqual(['range', 0, chunkSize - 1]);
    expect(ordersQueries[1].calls).toContainEqual(['range', chunkSize, chunkSize * 2 - 1]);
    expect(ordersCall).toBe(2);
  });

  it('deep-links to a settled cancelled order across all cancelled rows and adds it as linkedOrder', async () => {
    const unresolvedOrder = makeOrderRow({ id: idFor(1), friendly_id: 'G4B-100' });
    const settledOrder = makeOrderRow({
      id: idFor(2),
      friendly_id: 'G4B-005',
      payment_status: 'refunded',
      refund_status: 'refunded',
      created_at: '2026-12-01T10:00:00.000Z',
    });
    const ordersQuery = makeQuery({ data: [unresolvedOrder, settledOrder], error: null });
    const returnsQuery = makeQuery({
      data: [
        makeReturnRow({ order_id: idFor(1), status: 'pending' }),
        makeReturnRow({ order_id: idFor(2), status: 'returned' }),
      ],
      error: null,
    });
    const ridersQuery = makeQuery({
      data: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Ravi', phone: '9111111111' }],
      error: null,
    });
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') return ordersQuery.builder;
      if (table === 'riders') return ridersQuery.builder;
      return returnsQuery.builder;
    });

    const res = await readCancelledOrders({ order: 'G4B-005' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.orders.map((o) => o.id)).toEqual([idFor(1)]);
    expect(res.data.highlightedId).toBe(idFor(2));
    expect(res.data.linkedOrder?.id).toBe(idFor(2));
    expect(res.data.returns[idFor(2)]?.status).toBe('returned');
  });

  it('deep-links by UUID that is not in the default unresolved list via a cancelled lookup', async () => {
    const unresolvedOrder = makeOrderRow({ id: idFor(1) });
    const targetId = idFor(99);
    const targetOrder = makeOrderRow({
      id: targetId,
      friendly_id: 'G4B-099',
      payment_status: 'refunded',
      refund_status: 'refunded',
    });
    const listQuery = makeQuery({ data: [unresolvedOrder], error: null });
    const lookupQuery = makeQuery({ data: [targetOrder], error: null });
    const returnsQuery = makeQuery({
      data: [makeReturnRow({ order_id: idFor(1), status: 'pending' })],
      error: null,
    });
    const targetReturnQuery = makeQuery({
      data: [makeReturnRow({ order_id: targetId, status: 'returned' })],
      error: null,
    });
    let ordersCalls = 0;
    let returnCalls = 0;
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') {
        ordersCalls += 1;
        return ordersCalls === 1 ? listQuery.builder : lookupQuery.builder;
      }
      returnCalls += 1;
      return returnCalls === 1 ? returnsQuery.builder : targetReturnQuery.builder;
    });

    const res = await readCancelledOrders({ orderId: targetId });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.highlightedId).toBe(targetId);
    expect(res.data.linkedOrder?.id).toBe(targetId);
    expect(lookupQuery.calls).toContainEqual(['eq', 'id', targetId]);
    expect(lookupQuery.calls).toContainEqual(['limit', 1]);
    expect(targetReturnQuery.calls).toContainEqual(['in', 'order_id', [targetId]]);
    expect(res.data.returns[targetId]?.status).toBe('returned');
  });

  it('search mode searches all non-deleted cancelled orders server-side with 15/page offset and sanitized input', async () => {
    const rows = Array.from({ length: 16 }, (_, i) =>
      makeOrderRow({
        id: idFor(i + 1),
        friendly_id: `G4B-${200 + i}`,
        created_at: new Date(Date.UTC(2026, 11, 21, 10, 0, 60 - i)).toISOString(),
        payment_method: i % 2 === 0 ? 'online' : 'cod',
        payment_status: i % 2 === 0 ? 'requires_refund' : 'pending',
        refund_status: null,
        cancellation_refund_amount: i % 2 === 0 ? 100 : 0,
      }),
    );
    const ordersQuery = makeQuery({ data: rows, error: null });
    const returnsQuery = makeQuery({ data: [], error: null });
    const ridersQuery = makeQuery({ data: [], error: null });
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') return ordersQuery.builder;
      if (table === 'riders') return ridersQuery.builder;
      return returnsQuery.builder;
    });

    const res = await readCancelledOrders({ query: ' 987,(654 ', page: '2' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.query).toBe('987654');
    expect(res.data.page).toBe(2);
    expect(res.data.nextPage).toBe(3);
    expect(res.data.orders).toHaveLength(15);
    expect(ordersQuery.calls).toContainEqual([
      'or',
      'customer_phone.ilike.%987654%,customer_name.ilike.%987654%,friendly_id.ilike.%987654%',
    ]);
    expect(ordersQuery.calls).toContainEqual(['eq', 'order_status', 'cancelled']);
    expect(ordersQuery.calls).toContainEqual(['is', 'deleted_at', null]);
    expect(ordersQuery.calls).toContainEqual(['range', 15, 30]);
  });

  it('search mode returns nextPage null when no further rows exist and ignores All Orders date windows', async () => {
    const rows = Array.from({ length: 15 }, (_, i) =>
      makeOrderRow({
        id: idFor(i + 1),
        created_at: '2020-01-01T00:00:00.000Z',
        payment_method: 'cod',
        payment_status: 'pending',
        cancellation_refund_amount: 0,
      }),
    );
    const ordersQuery = makeQuery({ data: rows, error: null });
    const returnsQuery = makeQuery({ data: [], error: null });
    mocks.from.mockImplementation((table: string) =>
      table === 'orders' ? ordersQuery.builder : returnsQuery.builder,
    );

    const res = await readCancelledOrders({ query: 'G4B', page: '1' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.orders).toHaveLength(15);
    expect(res.data.nextPage).toBeNull();
    expect(ordersQuery.calls.some((call) => call[0] === 'gte' || call[0] === 'lt')).toBe(false);
    expect(ordersQuery.calls).toContainEqual(['range', 0, 15]);
  });

  it('sanitized empty or delimiter-only queries fall back to the unresolved default read', async () => {
    for (const query of ['   ', ',(()']) {
      const ordersQuery = makeQuery({ data: [], error: null });
      const returnsQuery = makeQuery({ data: [], error: null });
      mocks.from.mockImplementation((table: string) =>
        table === 'orders' ? ordersQuery.builder : returnsQuery.builder,
      );

      const res = await readCancelledOrders({ query, page: '3' });

      expect(res.success).toBe(true);
      if (!res.success) return;
      expect(res.data.query).toBe('');
      expect(res.data.page).toBe(1);
      expect(res.data.nextPage).toBeNull();
      expect(ordersQuery.calls.some((call) => call[0] === 'or')).toBe(false);
      expect(ordersQuery.calls).toContainEqual(['range', 0, CANCELLED_FETCH_CHUNK_SIZE - 1]);
    }
  });

  it('search mode deep-links across all cancelled orders and loads returns for page + linked rows', async () => {
    const pageRow = makeOrderRow({ id: idFor(1), friendly_id: 'G4B-200' });
    const linkedRow = makeOrderRow({
      id: idFor(2),
      friendly_id: 'G4B-005',
      created_at: '2026-01-01T00:00:00.000Z',
      payment_status: 'refunded',
      refund_status: 'refunded',
    });
    const searchQuery = makeQuery({ data: [pageRow], error: null });
    const lookupQuery = makeQuery({ data: [linkedRow], error: null });
    const returnsQuery = makeQuery({
      data: [
        makeReturnRow({ order_id: pageRow.id, status: 'pending' }),
        makeReturnRow({ order_id: linkedRow.id, status: 'returned' }),
      ],
      error: null,
    });
    const ridersQuery = makeQuery({ data: [], error: null });
    let ordersCalls = 0;
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') {
        ordersCalls += 1;
        return ordersCalls === 1 ? searchQuery.builder : lookupQuery.builder;
      }
      if (table === 'riders') return ridersQuery.builder;
      return returnsQuery.builder;
    });

    const res = await readCancelledOrders({ query: 'Asha', order: 'G4B-005' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.highlightedId).toBe(linkedRow.id);
    expect(res.data.linkedOrder?.id).toBe(linkedRow.id);
    expect(lookupQuery.calls).toContainEqual(['eq', 'friendly_id', 'G4B-005']);
    expect(lookupQuery.calls.some((call) => call[0] === 'or')).toBe(false);
    expect(lookupQuery.calls.some((call) => call[0] === 'gte')).toBe(false);
    expect(returnsQuery.calls).toContainEqual(['in', 'order_id', [pageRow.id, linkedRow.id]]);
    expect(res.data.returns[linkedRow.id]?.status).toBe('returned');
  });

  it('applies the today filter to the cancelled orders query but not the deep-link lookup across all cancelled', async () => {
    const ordersQuery = makeQuery({ data: [], error: null });
    const lookupQuery = makeQuery({ data: [], error: null });
    const returnsQuery = makeQuery({ data: [], error: null });
    let ordersCalls = 0;
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') {
        ordersCalls += 1;
        return ordersCalls === 1 ? ordersQuery.builder : lookupQuery.builder;
      }
      return returnsQuery.builder;
    });

    await readCancelledOrders({ query: 'Asha', today: true, orderId: idFor(9) });

    expect(ordersQuery.calls).toContainEqual([
      'gte',
      'created_at',
      expect.any(String),
    ]);
    expect(lookupQuery.calls.some((call) => call[0] === 'gte')).toBe(false);
  });

  it('defaults invalid page numbers to 1 and clamps huge pages', async () => {
    const ordersQuery = makeQuery({ data: [], error: null });
    const returnsQuery = makeQuery({ data: [], error: null });
    mocks.from.mockImplementation((table: string) =>
      table === 'orders' ? ordersQuery.builder : returnsQuery.builder,
    );

    const res = await readCancelledOrders({ query: 'Asha', page: '-3' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.page).toBe(1);
    expect(ordersQuery.calls).toContainEqual(['range', 0, 15]);
  });

  it('masks DB errors without leaking schema details', async () => {
    const ordersQuery = makeQuery({
      data: null,
      error: { message: 'relation "orders" does not exist' },
    });
    mocks.from.mockReturnValue(ordersQuery.builder);

    const res = await readCancelledOrders();

    expect(res.success).toBe(false);
    if (res.success) return;
    expect(res.error).toBe('Could not load cancelled orders');
    expect(mocks.loggerError).toHaveBeenCalled();
  });

  it('createEmptyCancelledOrdersPage returns an empty page shape', () => {
    expect(createEmptyCancelledOrdersPage('Asha')).toEqual({
      orders: [],
      linkedOrder: null,
      highlightedId: null,
      returns: {},
      query: 'Asha',
      page: 1,
      nextPage: null,
    });
  });
});

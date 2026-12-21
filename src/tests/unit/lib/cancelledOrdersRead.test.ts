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
  CANCELLED_ORDER_COLUMNS,
  readCancelledOrders,
} from '@/lib/cancelledOrdersRead';

type QueryResult = { data?: unknown; error?: { message: string } | null };

interface RecordedQuery {
  table: string;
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
  return { table: '', calls, builder };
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
    refund_status: 'pending',
    refunded_amount: null,
    cancelled_by: 'customer',
    cancel_reason: 'Taking too long',
    customer_help_message: null,
    cancellation_stage: 2,
    cancellation_refund_amount: 150,
    rider_id: '22222222-2222-4222-8222-222222222222',
    rider_phone: '9111111111',
    ...overrides,
  };
}

describe('readCancelledOrders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('selects explicit columns excluding heavy blobs and scopes to cancelled non-deleted orders newest-first 50/page', async () => {
    const ordersQuery = makeQuery({
      data: Array.from({ length: 51 }, (_, i) =>
        makeOrderRow({
          id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
          friendly_id: `G4B-${100 + i}`,
        }),
      ),
      error: null,
    });
    const returnsQuery = makeQuery({
      data: [
        {
          order_id: '00000000-0000-4000-8000-000000000001',
          status: 'pending',
          confirmed_by: null,
          handed_back_at: null,
          force_closed_at: null,
          penalty_amount: 0,
          penalty_reason: null,
        },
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

    const cols = CANCELLED_ORDER_COLUMNS.split(',').map((c) => c.trim());
    expect(cols).not.toContain('*');
    expect(cols).not.toContain('route_polyline');
    expect(cols).not.toContain('delivery_code_encrypted');
    expect(CANCELLED_ORDER_COLUMNS).not.toContain('riders(');
    expect(cols).toContain('cancellation_refund_amount');

    const res = await readCancelledOrders({ page: '2' });

    expect(res.success).toBe(true);
    if (!res.success) return;

    expect(ordersQuery.calls).toContainEqual(['select', CANCELLED_ORDER_COLUMNS]);
    expect(ordersQuery.calls).toContainEqual(['eq', 'order_status', 'cancelled']);
    expect(ordersQuery.calls).toContainEqual(['is', 'deleted_at', null]);
    expect(ordersQuery.calls).toContainEqual([
      'order',
      'created_at',
      { ascending: false, nullsFirst: false },
    ]);
    expect(ordersQuery.calls).toContainEqual(['order', 'id', { ascending: false }]);
    expect(ordersQuery.calls).toContainEqual(['range', 50, 100]);

    expect(res.data.orders).toHaveLength(50);
    expect(res.data.page).toBe(2);
    expect(res.data.nextPage).toBe(3);
    expect(res.data.orders[0].items).toEqual([{ id: 'm1', name: 'Dosa', quantity: 2, price: 80 }]);
    expect(res.data.orders[0].riders).toEqual({ name: 'Ravi', phone: '9111111111' });

    expect(returnsQuery.calls).toContainEqual([
      'select',
      'order_id, status, confirmed_by, handed_back_at, force_closed_at, penalty_amount, penalty_reason',
    ]);
    expect(res.data.returns['00000000-0000-4000-8000-000000000001']).toEqual({
      order_id: '00000000-0000-4000-8000-000000000001',
      status: 'pending',
      confirmed_by: null,
      handed_back_at: null,
      force_closed_at: null,
      penalty_amount: 0,
      penalty_reason: null,
    });
  });

  it('applies sanitized server-side ?q= search and optional today filter', async () => {
    const ordersQuery = makeQuery({ data: [], error: null });
    mocks.from.mockReturnValue(ordersQuery.builder);

    const res = await readCancelledOrders({ query: ' 987,(654 ', today: true });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.query).toBe('987654');
    expect(ordersQuery.calls).toContainEqual([
      'or',
      'customer_phone.ilike.%987654%,customer_name.ilike.%987654%,friendly_id.ilike.%987654%',
    ]);
    expect(ordersQuery.calls.some(([m]) => m === 'gte')).toBe(true);
  });

  it('resolves an out-of-page friendly_id deep link into linkedOrder + highlightedId and loads its return row', async () => {
    const page1Row = makeOrderRow({
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      friendly_id: 'G4B-999',
    });
    const outOfPageRow = makeOrderRow({
      id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      friendly_id: 'G4B-005',
      created_at: '2026-12-01T10:00:00.000Z',
    });

    const pageQuery = makeQuery({ data: [page1Row], error: null });
    const lookupQuery = makeQuery({ data: [outOfPageRow], error: null });
    const returnsQuery = makeQuery({
      data: [
        {
          order_id: outOfPageRow.id,
          status: 'returned',
          confirmed_by: 'owner',
          handed_back_at: '2026-12-01T10:30:00.000Z',
          force_closed_at: null,
          penalty_amount: 0,
          penalty_reason: null,
        },
      ],
      error: null,
    });
    const ridersQuery = makeQuery({
      data: [{ id: '22222222-2222-4222-8222-222222222222', name: 'Ravi', phone: '9111111111' }],
      error: null,
    });

    let ordersCalls = 0;
    mocks.from.mockImplementation((table: string) => {
      if (table === 'orders') {
        ordersCalls += 1;
        return ordersCalls === 1 ? pageQuery.builder : lookupQuery.builder;
      }
      if (table === 'riders') return ridersQuery.builder;
      return returnsQuery.builder;
    });

    const res = await readCancelledOrders({ order: 'G4B-005' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.highlightedId).toBe(outOfPageRow.id);
    expect(res.data.linkedOrder?.id).toBe(outOfPageRow.id);
    expect(lookupQuery.calls).toContainEqual(['eq', 'friendly_id', 'G4B-005']);
    expect(lookupQuery.calls).toContainEqual(['limit', 1]);
    expect(returnsQuery.calls).toContainEqual([
      'in',
      'order_id',
      [page1Row.id, outOfPageRow.id],
    ]);
    expect(res.data.returns[outOfPageRow.id]?.status).toBe('returned');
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
});

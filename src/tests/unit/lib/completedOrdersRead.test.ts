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
  for (const method of ['select', 'eq', 'is', 'in', 'or', 'order', 'range']) {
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
    rider_id: '22222222-2222-4222-8222-222222222222',
    rider_phone: '9111111111',
    manual_dispatch: false,
    delivery_override_at: null,
    ...overrides,
  };
}

describe('readCompletedOrders', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('selects explicit columns including auto_completed_at without ambiguous riders embed, hydrates riders via separate lookup, and pages delivered non-deleted rows newest-first', async () => {
    const rows = Array.from({ length: 51 }, (_, i) =>
      makeCompletedRow({
        id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
        friendly_id: `ORD-${100 + i}`,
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

    expect(COMPLETED_ORDER_COLUMNS).not.toContain('*');
    expect(COMPLETED_ORDER_COLUMNS).not.toContain('route_polyline');
    expect(COMPLETED_ORDER_COLUMNS).not.toContain('delivery_code_encrypted');
    expect(COMPLETED_ORDER_COLUMNS).not.toContain('riders(');
    expect(COMPLETED_ORDER_COLUMNS).toContain('auto_completed_at');

    const res = await readCompletedOrders({ page: '2' });

    expect(res.success).toBe(true);
    if (!res.success) return;

    expect(mocks.from).toHaveBeenCalledWith('orders');
    expect(mocks.from).toHaveBeenCalledWith('riders');
    expect(ordersQuery.calls).toContainEqual(['select', COMPLETED_ORDER_COLUMNS]);
    expect(ordersQuery.calls).toContainEqual(['eq', 'order_status', 'delivered']);
    expect(ordersQuery.calls).toContainEqual(['is', 'deleted_at', null]);
    expect(ordersQuery.calls).toContainEqual([
      'order',
      'delivered_at',
      { ascending: false, nullsFirst: false },
    ]);
    expect(ordersQuery.calls).toContainEqual([
      'order',
      'created_at',
      { ascending: false, nullsFirst: false },
    ]);
    expect(ordersQuery.calls).toContainEqual(['order', 'id', { ascending: false }]);
    expect(ordersQuery.calls).toContainEqual(['range', 50, 100]);
    expect(ridersQuery.calls).toContainEqual(['select', 'id, name, phone']);
    expect(ridersQuery.calls).toContainEqual([
      'in',
      'id',
      ['22222222-2222-4222-8222-222222222222'],
    ]);

    expect(res.data.orders).toHaveLength(50);
    expect(res.data.page).toBe(2);
    expect(res.data.nextPage).toBe(3);
    expect(res.data.orders[0].auto_completed_at).toBe('2026-12-21T10:00:00.000Z');
    expect(res.data.orders[1].auto_completed_at).toBeNull();
    expect(res.data.orders[0].items).toEqual([{ id: 'm1', name: 'Dosa', quantity: 2, price: 80 }]);
    expect(res.data.orders[0].riders).toEqual({ name: 'Ravi', phone: '9111111111' });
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
    expect(ordersQuery.calls).toContainEqual(['range', 0, 50]);
    expect(res.data.page).toBe(1);
    expect(res.data.nextPage).toBeNull();
    expect(res.data.orders[0].riders).toBeNull();
  });

  it('applies sanitized server-side ?q= search across phone, customer name, and friendly_id', async () => {
    const ordersQuery = makeQuery({ data: [], error: null });
    mocks.from.mockReturnValue(ordersQuery.builder);

    const res = await readCompletedOrders({ query: ' 987,(654 ' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(res.data.query).toBe('987654');
    expect(ordersQuery.calls).toContainEqual([
      'or',
      'customer_phone.ilike.%987654%,customer_name.ilike.%987654%,friendly_id.ilike.%987654%',
    ]);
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

  it('createEmptyCompletedOrdersPage returns an empty page shape', () => {
    expect(createEmptyCompletedOrdersPage('Asha')).toEqual({
      orders: [],
      query: 'Asha',
      page: 1,
      nextPage: null,
    });
  });
});

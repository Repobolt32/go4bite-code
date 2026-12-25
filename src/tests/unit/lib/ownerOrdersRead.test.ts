// @vitest-environment node
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.from },
}));

import { ACTIVE_ORDER_STATUSES, readOwnerOrders } from '@/lib/ownerOrdersRead';

type QueryResult = { data?: unknown; error?: { message: string } | null };

interface RecordedQuery {
  calls: Array<[string, ...unknown[]]>;
  builder: Record<string, unknown>;
}

function makeQuery(result: QueryResult): RecordedQuery {
  const calls: Array<[string, ...unknown[]]> = [];
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'is', 'in', 'gte', 'or', 'order', 'limit']) {
    builder[method] = (...args: unknown[]) => {
      calls.push([method, ...args]);
      return builder;
    };
  }
  builder.then = (
    onFulfilled: (value: QueryResult) => unknown,
    onRejected?: (reason: unknown) => unknown,
  ) => Promise.resolve(result).then(onFulfilled, onRejected);
  return { calls, builder };
}

function makeOwnerRow(overrides: Record<string, unknown> = {}) {
  return {
    id: '11111111-1111-4111-8111-111111111111',
    order_status: 'preparing',
    payment_method: 'cod',
    payment_status: 'pending',
    created_at: '2026-12-20T10:00:00.000Z',
    items: '[]',
    ...overrides,
  };
}

describe('readOwnerOrders active-only scope', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-21T10:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exports the four active order statuses', () => {
    expect(ACTIVE_ORDER_STATUSES).toEqual([
      'confirmed',
      'preparing',
      'ready',
      'out_for_delivery',
    ]);
  });

  it('scopes the query to active statuses, excludes deleted rows, newest-first, capped at 50', async () => {
    const query = makeQuery({ data: [makeOwnerRow()], error: null });
    mocks.from.mockReturnValue(query.builder);

    const res = await readOwnerOrders();

    expect(res.success).toBe(true);
    expect(mocks.from).toHaveBeenCalledWith('orders');
    expect(query.calls).toContainEqual(['select', expect.stringContaining('id')]);
    expect(query.calls).toContainEqual(['in', 'order_status', ACTIVE_ORDER_STATUSES]);
    expect(query.calls).toContainEqual(['is', 'deleted_at', null]);
    expect(query.calls).toContainEqual(['order', 'created_at', { ascending: false }]);
    expect(query.calls).toContainEqual(['limit', 50]);
  });

  it('applies an active status filter and ignores non-active filters instead of widening', async () => {
    const activeQuery = makeQuery({ data: [], error: null });
    mocks.from.mockReturnValueOnce(activeQuery.builder);
    await readOwnerOrders({ statusFilter: 'ready' });
    expect(activeQuery.calls).toContainEqual(['eq', 'order_status', 'ready']);
    expect(activeQuery.calls).toContainEqual(['in', 'order_status', ACTIVE_ORDER_STATUSES]);

    for (const invalid of ['cancelled', 'delivered', 'bogus']) {
      const query = makeQuery({ data: [], error: null });
      mocks.from.mockReturnValueOnce(query.builder);
      await readOwnerOrders({ statusFilter: invalid });
      expect(query.calls.some((call) => call[0] === 'eq')).toBe(false);
      expect(query.calls).toContainEqual(['in', 'order_status', ACTIVE_ORDER_STATUSES]);
    }
  });

  it('keeps search and since filters and hides confirmed orders inside the release window', async () => {
    const now = Date.now();
    const query = makeQuery({
      data: [
        makeOwnerRow({
          id: 'held',
          order_status: 'confirmed',
          payment_method: 'cod',
          created_at: new Date(now - 5_000).toISOString(),
        }),
        makeOwnerRow({
          id: 'released',
          order_status: 'confirmed',
          payment_method: 'cod',
          created_at: new Date(now - 120_000).toISOString(),
        }),
        makeOwnerRow({ id: 'prep', order_status: 'preparing' }),
      ],
      error: null,
    });
    mocks.from.mockReturnValue(query.builder);

    const res = await readOwnerOrders({ query: ' 987,(654 ', updatedSince: '2026-12-20T00:00:00.000Z' });

    expect(res.success).toBe(true);
    if (!res.success) return;
    expect(query.calls).toContainEqual([
      'or',
      'customer_phone.ilike.%987654%,customer_name.ilike.%987654%,friendly_id.ilike.%987654%',
    ]);
    expect(query.calls).toContainEqual(['gte', 'updated_at', '2026-12-20T00:00:00.000Z']);
    expect(res.data?.map((row) => row.id)).toEqual(['released', 'prep']);
  });

  it('returns a failure result when the query errors', async () => {
    const query = makeQuery({ data: null, error: { message: 'db down' } });
    mocks.from.mockReturnValue(query.builder);

    const res = await readOwnerOrders();

    expect(res).toEqual({ success: false, error: 'db down' });
  });
});

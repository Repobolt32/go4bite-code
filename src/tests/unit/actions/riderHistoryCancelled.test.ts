import { describe, it, expect, vi, beforeEach } from 'vitest';

/**
 * Invariant #1, UI surface: a cancelled trip the settlement pays for must be
 * visible in the rider's History — not only in Earnings. This history read is
 * the data source for that tab, so the rule lives here.
 */

const mocks = vi.hoisted(() => ({
  verifyRiderToken: vi.fn(),
  from: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  verifyRiderToken: mocks.verifyRiderToken,
  verifyAdminSession: vi.fn(),
  verifyRiderSession: vi.fn(),
  signRiderSession: vi.fn(),
  refreshRiderToken: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.from },
}));

vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: vi.fn().mockResolvedValue({
    upTo2Km: 30,
    upTo3_5Km: 40,
    perKmRate: 12,
  }),
}));

vi.mock('@/lib/validation', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/validation')>();
  return { ...actual, isValidUUID: (id: string) => /^[0-9a-f-]{36}$/i.test(id) };
});

import { getRider24HHistory } from '@/app/actions/riderActions';

const RIDER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
const OTHER_RIDER_ID = 'ffffffff-1111-2222-3333-444444444444';
const NOW = Date.now();
const recent = new Date(NOW - 60 * 60 * 1000).toISOString();
const older = new Date(NOW - 2 * 60 * 60 * 1000).toISOString();
const stale = new Date(NOW - 30 * 60 * 60 * 1000).toISOString();

type DbRow = Record<string, unknown>;

const rows: DbRow[] = [
  // Delivered, recent: the classic History row.
  {
    id: 'delivered-1',
    rider_id: RIDER_ID,
    order_status: 'delivered',
    rider_earning: 41,
    delivered_at: older,
    updated_at: older,
  },
  // Cancelled with pay, recent: settlement includes it, so History must too.
  {
    id: 'cancelled-paid-1',
    rider_id: RIDER_ID,
    order_status: 'cancelled',
    rider_earning: 49,
    delivered_at: null,
    updated_at: recent,
  },
  // Cancelled with no earning: nothing to show in a money history.
  {
    id: 'cancelled-unpaid-1',
    rider_id: RIDER_ID,
    order_status: 'cancelled',
    rider_earning: 0,
    delivered_at: null,
    updated_at: recent,
  },
  // Paid but outside the 24 h window.
  {
    id: 'cancelled-stale-1',
    rider_id: RIDER_ID,
    order_status: 'cancelled',
    rider_earning: 60,
    delivered_at: null,
    updated_at: stale,
  },
  // Another rider's trip must never leak in.
  {
    id: 'other-rider-1',
    rider_id: OTHER_RIDER_ID,
    order_status: 'cancelled',
    rider_earning: 80,
    delivered_at: null,
    updated_at: recent,
  },
];

type Filter = { op: 'eq' | 'in' | 'gt' | 'gte'; column: string; value: unknown };

function matches(row: DbRow, filter: Filter): boolean {
  const value = row[filter.column];
  switch (filter.op) {
    case 'eq':
      return value === filter.value;
    case 'in':
      return (filter.value as unknown[]).includes(value);
    case 'gt':
      return typeof value === 'number' && value > Number(filter.value);
    case 'gte':
      return typeof value === 'string' && value >= String(filter.value);
  }
}

function makeChain() {
  const filters: Filter[] = [];
  let orderBy: { column: string; ascending: boolean } | null = null;
  let max: number | null = null;
  const chain: Record<string, unknown> = {};

  const materialize = () => {
    let result = rows.filter((row) => filters.every((filter) => matches(row, filter)));
    if (orderBy) {
      const { column, ascending } = orderBy;
      result = [...result].sort((a, b) => {
        const av = String(a[column] ?? '');
        const bv = String(b[column] ?? '');
        if (av === bv) return 0;
        return (av < bv ? -1 : 1) * (ascending ? 1 : -1);
      });
    }
    return max == null ? result : result.slice(0, max);
  };

  chain.select = () => chain;
  chain.eq = (column: string, value: unknown) => {
    filters.push({ op: 'eq', column, value });
    return chain;
  };
  chain.in = (column: string, value: unknown[]) => {
    filters.push({ op: 'in', column, value });
    return chain;
  };
  chain.gt = (column: string, value: unknown) => {
    filters.push({ op: 'gt', column, value });
    return chain;
  };
  chain.gte = (column: string, value: unknown) => {
    filters.push({ op: 'gte', column, value });
    return chain;
  };
  chain.order = (column: string, options?: { ascending?: boolean }) => {
    orderBy = { column, ascending: options?.ascending ?? true };
    return chain;
  };
  chain.limit = (value: number) => {
    max = value;
    return chain;
  };
  chain.then = (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
    Promise.resolve({ data: materialize(), error: null }).then(resolve, reject);

  return chain;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.verifyRiderToken.mockResolvedValue({
    success: true,
    session: { id: RIDER_ID, name: 'Rider One', phone: '1' },
  });
  mocks.from.mockImplementation(() => makeChain());
});

describe('rider History — cancelled-trip parity', () => {
  it('returns recent paid cancelled trips alongside delivered ones', async () => {
    const result = await getRider24HHistory('valid_token', RIDER_ID);

    expect(result.success).toBe(true);
    const ids = (result.data as DbRow[]).map((row) => row.id);
    expect(ids).toContain('delivered-1');
    expect(ids).toContain('cancelled-paid-1');
    expect(ids).not.toContain('cancelled-unpaid-1');
    expect(ids).not.toContain('cancelled-stale-1');
    expect(ids).not.toContain('other-rider-1');

    const cancelled = (result.data as DbRow[]).find((row) => row.id === 'cancelled-paid-1');
    expect(cancelled?.order_status).toBe('cancelled');
    expect(Number(cancelled?.rider_earning)).toBe(49);
    expect(cancelled?.updated_at).toBe(recent);
  });
});

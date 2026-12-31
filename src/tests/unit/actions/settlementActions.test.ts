import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  mockVerifyAdminSession: vi.fn(),
  mockVerifyRiderSession: vi.fn(),
  mockVerifyRiderToken: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: mocks.mockVerifyAdminSession,
  verifyRiderSession: mocks.mockVerifyRiderSession,
  verifyRiderToken: mocks.mockVerifyRiderToken,
}));

const supabaseMocks = vi.hoisted(() => ({
  mockFrom: vi.fn(),
  mockRpc: vi.fn(),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: {
    from: supabaseMocks.mockFrom,
    rpc: supabaseMocks.mockRpc,
  },
}));

vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: vi.fn().mockResolvedValue({
    flatUpTo2Km: 20,
    perKmAbove2: 12,
  }),
}));

import { computeSettlementBreakdown } from '@/lib/riderPayout';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import {
  getRiderSettlementHistory,
  getRiderSettlementOverview,
  getSettlementHistory,
  settleWeeklyPayout,
} from '@/app/actions/settlementActions';

const VALID_RIDER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const emptyChain = {
  select: () => emptyChain,
  eq: () => emptyChain,
  in: () => emptyChain,
  gte: () => emptyChain,
  gt: () => emptyChain,
  is: () => Promise.resolve({ data: [], error: null }),
  lte: () => Promise.resolve({ data: [], error: null }),
};

function makeSettlementOrdersChain(opts: {
  delivered?: { data: unknown; error: unknown };
  active?: { data: unknown; error: unknown };
  cancelled?: { data: unknown; error: unknown };
} = {}) {
  let awaitCount = 0;
  const chain: Record<string, unknown> = {
    select: () => chain,
    is: () => chain,
    eq: () => chain,
    not: () => chain,
    gte: () => chain,
    lte: () => chain,
    order: () => Promise.resolve(opts.delivered ?? { data: [], error: null }),
    then: (resolve: (v: unknown) => unknown, reject?: (r: unknown) => unknown) => {
      awaitCount += 1;
      const result = awaitCount === 1
        ? (opts.active ?? { data: [], error: null })
        : (opts.cancelled ?? { data: [], error: null });
      return Promise.resolve(result).then(resolve, reject);
    },
  };
  return chain;
}

describe('computeSettlementBreakdown', () => {
  const config = { flatUpTo2Km: 20, perKmAbove2: 12 };

  it('pays the distance slab when rider_earning is null', () => {
    const result = computeSettlementBreakdown(
      [{ rider_earning: null, distance_km: 4 }],
      [],
      [],
      config,
    );
    expect(result.deliveredEarnings).toBe(48);
    expect(result.netTotal).toBe(48);
  });

  it('adds return legs only for returned and subtracts both penalty statuses', () => {
    const result = computeSettlementBreakdown(
      [{ rider_earning: 100, distance_km: 2 }],
      [{ rider_earning: 49 }],
      [
        { status: 'returned', return_leg_earning: 49, penalty_amount: 410 },
        { status: 'force_closed', return_leg_earning: 49, penalty_amount: 100 },
      ],
      config,
    );
    expect(result).toEqual({
      deliveredEarnings: 100,
      deliveredBasePay: 100,
      deliveredReturnPay: 0,
      deliveredPeakPay: 0,
      cancelledLegEarnings: 49,
      returnLegEarnings: 49,
      penaltyTotal: 510,
      netTotal: -312,
    });
    expect(
      result.deliveredEarnings +
        result.cancelledLegEarnings +
        result.returnLegEarnings -
        result.penaltyTotal,
    ).toBe(result.netTotal);
  });
});

describe('settleWeeklyPayout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockVerifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
    supabaseMocks.mockRpc.mockResolvedValue({ error: null });
  });

  it('excludes soft-deleted cancelled orders from the settlement payload', async () => {
    const mockOrders = [
      { rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T10:00:00.000Z' },
    ];

    let deletedAtFilters = 0;
    let lteCalls = 0;
    const ordersChain: Record<string, unknown> = {
      select: () => ordersChain,
      is: (column: string, value: unknown) => {
        if (column === 'deleted_at' && value === null) deletedAtFilters += 1;
        return ordersChain;
      },
      eq: () => ordersChain,
      not: () => ordersChain,
      gte: () => ordersChain,
      // Delivered query chains .order after .lte; cancelled query awaits .lte.
      lte: () => {
        lteCalls += 1;
        if (lteCalls === 1) return ordersChain;
        return Promise.resolve({
          data: [{ id: 'c1', rider_earning: 49 }],
          error: null,
        });
      },
      order: () => Promise.resolve({ data: mockOrders, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
    };

    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });
    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(true);
    // Delivered 41 + non-deleted cancelled 49; the deleted row never reaches the payload.
    expect(deletedAtFilters).toBe(2);
    expect(supabaseMocks.mockRpc).toHaveBeenCalledWith('settle_rider_week_with_penalties', expect.objectContaining({
      p_total_deliveries: 1,
      p_total_earnings: 90,
    }));
  });

  it('rejects a week with no payable activity', async () => {
    const ordersChain = makeSettlementOrdersChain();

    const overlapChain = {
      select: () => overlapChain,
      eq: () => overlapChain,
      neq: () => overlapChain,
      lt: () => overlapChain,
      gt: () => overlapChain,
      limit: () => Promise.resolve({ data: [], error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'rider_settlements') return overlapChain;
      return emptyChain;
    });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('No payable activity found for this rider in the specified week');
    expect(supabaseMocks.mockRpc).not.toHaveBeenCalled();
  });

  it('settles a cancelled-only week with zero deliveries', async () => {
    const ordersChain = makeSettlementOrdersChain({
      cancelled: { data: [{ id: 'c1', rider_earning: 49 }], error: null },
    });

    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });
    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(true);
    expect(supabaseMocks.mockRpc).toHaveBeenCalledWith('settle_rider_week_with_penalties', expect.objectContaining({
      p_total_deliveries: 0,
      p_total_earnings: 49,
    }));
  });

  it('settles a returned-only week with zero deliveries', async () => {
    const ordersChain = makeSettlementOrdersChain();

    const returnsChain = {
      select: () => returnsChain,
      eq: () => returnsChain,
      in: () => returnsChain,
      gte: () => returnsChain,
      gt: () => returnsChain,
      lte: () => Promise.resolve({
        data: [{ id: 'r1', status: 'returned', return_leg_earning: 49, penalty_amount: 0 }],
        error: null,
      }),
      is: () => Promise.resolve({ data: [], error: null }),
    };

    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'order_returns') return returnsChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });
    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(true);
    expect(supabaseMocks.mockRpc).toHaveBeenCalledWith('settle_rider_week_with_penalties', expect.objectContaining({
      p_total_deliveries: 0,
      p_total_earnings: 49,
    }));
  });

  it('settles a force_closed-penalty-only week with zero deliveries', async () => {
    const ordersChain = makeSettlementOrdersChain();

    const returnsChain = {
      select: () => returnsChain,
      eq: () => returnsChain,
      in: () => returnsChain,
      gte: () => returnsChain,
      gt: () => returnsChain,
      lte: () => Promise.resolve({
        data: [{ id: 'r1', status: 'force_closed', return_leg_earning: 49, penalty_amount: 100 }],
        error: null,
      }),
      // Unapplied-penalty read: the penalty is rider-wide and not yet applied.
      is: () => Promise.resolve({ data: [{ id: 'r1', penalty_amount: 100 }], error: null }),
    };

    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'order_returns') return returnsChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });
    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(true);
    // Zero deliveries and zero leg pay: only the gross (0) goes to the RPC;
    // the penalty and the resulting debt are applied atomically in the DB.
    expect(supabaseMocks.mockRpc).toHaveBeenCalledWith('settle_rider_week_with_penalties', {
      p_rider_id: VALID_RIDER_ID,
      p_week_start: '2026-06-15',
      p_week_end: '2026-06-21',
      p_total_deliveries: 0,
      p_total_earnings: 0,
      p_total_bonus: 0,
      p_notes: null,
      p_delivered_base_pay: 0,
      p_delivered_return_pay: 0,
      p_delivered_peak_pay: 0,
    });
  });

  it('settles when the only activity is an unapplied penalty from another week', async () => {
    const ordersChain = makeSettlementOrdersChain();

    const returnsChain = {
      select: () => returnsChain,
      eq: () => returnsChain,
      in: () => returnsChain,
      gte: () => returnsChain,
      gt: () => returnsChain,
      // Nothing was confirmed inside the requested week.
      lte: () => Promise.resolve({ data: [], error: null }),
      // But an old penalty is still unapplied, so the week is settleable and
      // the penalty is charged by the atomic RPC.
      is: () => Promise.resolve({ data: [{ id: 'old-penalty', penalty_amount: 75 }], error: null }),
    };

    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'order_returns') return returnsChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });
    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(true);
    expect(supabaseMocks.mockRpc).toHaveBeenCalledWith('settle_rider_week_with_penalties', {
      p_rider_id: VALID_RIDER_ID,
      p_week_start: '2026-06-15',
      p_week_end: '2026-06-21',
      p_total_deliveries: 0,
      p_total_earnings: 0,
      p_total_bonus: 0,
      p_notes: null,
      p_delivered_base_pay: 0,
      p_delivered_return_pay: 0,
      p_delivered_peak_pay: 0,
    });
  });

  it.each(['active', 'cancelled', 'returns', 'penalties', 'notes'] as const)(
    'aborts before the RPC when the %s read errors',
    async (kind) => {
      const delivered = [{
        rider_id: VALID_RIDER_ID,
        rider_earning: 41,
        distance_km: 2,
        delivered_at: '2026-06-15T10:00:00.000Z',
      }];

      const ordersChain = makeSettlementOrdersChain({
        delivered: { data: delivered, error: null },
        active: kind === 'active' ? { data: null, error: { message: 'boom' } } : undefined,
        cancelled: kind === 'cancelled' ? { data: null, error: { message: 'boom' } } : undefined,
      });

      const returnsChain = {
        select: () => returnsChain,
        eq: () => returnsChain,
        in: () => returnsChain,
        gte: () => returnsChain,
        gt: () => returnsChain,
        lte: () => Promise.resolve({
          data: null,
          error: kind === 'returns' ? { message: 'boom' } : null,
        }),
        is: () => Promise.resolve({
          data: null,
          error: kind === 'penalties' ? { message: 'boom' } : null,
        }),
      };

      const settlementChain = {
        select: () => settlementChain,
        eq: () => settlementChain,
        neq: () => settlementChain,
        lt: () => settlementChain,
        gt: () => settlementChain,
        limit: () => Promise.resolve({ data: [], error: null }),
        maybeSingle: () => Promise.resolve({
          data: null,
          error: kind === 'notes' ? { message: 'boom' } : null,
        }),
        single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
      };

      supabaseMocks.mockFrom.mockImplementation((table: string) => {
        if (table === 'orders') return ordersChain;
        if (table === 'order_returns') return returnsChain;
        if (table === 'rider_settlements') return settlementChain;
        return emptyChain;
      });

      const result = await settleWeeklyPayout({
        riderId: VALID_RIDER_ID,
        weekStart: '2026-06-15',
        weekEnd: '2026-06-21',
      });

      expect(result.success).toBe(false);
      expect(supabaseMocks.mockRpc).not.toHaveBeenCalled();
    },
  );

  it('should calculate amounts from actual orders and settle via one atomic RPC', async () => {
    const mockOrders = [
      { rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T10:00:00.000Z' },
      { rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T11:00:00.000Z' },
      { rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T12:00:00.000Z' },
      { rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T13:00:00.000Z' },
      { rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T14:00:00.000Z' },
      { rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T15:00:00.000Z' },
    ];

    const ordersChain: Record<string, unknown> = {
      select: () => ordersChain,
      is: () => ordersChain,
      eq: () => ordersChain,
      not: () => ordersChain,
      gte: () => ordersChain,
      lte: () => ordersChain,
      order: () => Promise.resolve({ data: mockOrders, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
    };

    let upsertCalled = false;
    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      upsert: () => {
        upsertCalled = true;
        return settlementChain;
      },
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    let updatedAmount: number | null = null;
    const ridersChain = {
      select: () => ridersChain,
      update: (values: Record<string, unknown>) => {
        updatedAmount = values.total_settled as number;
        return ridersChain;
      },
      eq: () => ridersChain,
      single: () => Promise.resolve({ data: { total_settled: 0 }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'rider_settlements') return settlementChain;
      if (table === 'riders') return ridersChain;
      return emptyChain;
    });

    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(true);

    // HUNT-008: exactly one write roundtrip — the atomic penalty-aware RPC
    // carrying the app-computed gross totals (6 deliveries x stored ₹41 = ₹246;
    // no nightly bonus under slab payout).
    expect(supabaseMocks.mockRpc).toHaveBeenCalledTimes(1);
    expect(supabaseMocks.mockRpc).toHaveBeenCalledWith('settle_rider_week_with_penalties', {
      p_rider_id: VALID_RIDER_ID,
      p_week_start: '2026-06-15',
      p_week_end: '2026-06-21',
      p_total_deliveries: 6,
      p_total_earnings: 246,
      p_total_bonus: 0,
      p_notes: null,
      p_delivered_base_pay: 246,
      p_delivered_return_pay: 0,
      p_delivered_peak_pay: 0,
    });

    // No separate upsert or ledger write from the app layer.
    expect(upsertCalled).toBe(false);
    expect(updatedAmount).toBeNull();
  });

  it('recomputes earning from distance_km for a NULL rider_earning instead of silently paying 0', async () => {
    const mockOrders = [
      { id: 'order-a1', rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T10:00:00.000Z' },
      { id: 'order-b2', rider_id: VALID_RIDER_ID, rider_earning: null, distance_km: 5.0, delivered_at: '2026-06-15T11:00:00.000Z' },
    ];

    const ordersChain: Record<string, unknown> = {
      select: () => ordersChain,
      is: () => ordersChain,
      eq: () => ordersChain,
      not: () => ordersChain,
      gte: () => ordersChain,
      lte: () => ordersChain,
      order: () => Promise.resolve({ data: mockOrders, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
    };

    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });

    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(true);
    // order1: stored 41. order2: NULL stored earning -> 5.0 km slab = rate x km
    // = 12 x 5 = 60. Total 101, no bonus.
    expect(supabaseMocks.mockRpc).toHaveBeenCalledTimes(1);
    expect(supabaseMocks.mockRpc).toHaveBeenCalledWith('settle_rider_week_with_penalties', {
      p_rider_id: VALID_RIDER_ID,
      p_week_start: '2026-06-15',
      p_week_end: '2026-06-21',
      p_total_deliveries: 2,
      p_total_earnings: 101,
      p_total_bonus: 0,
      p_notes: null,
      p_delivered_base_pay: 101,
      p_delivered_return_pay: 0,
      p_delivered_peak_pay: 0,
    });
  });

  it('settles frozen rider breakdown and NULL-earning fallback from the rider payout config, unaffected by customer delivery fees', async () => {
    vi.mocked(getRiderPayoutConfig).mockResolvedValueOnce({
      flatUpTo2Km: 30,
      perKmAbove2: 20,
    });
    const mockOrders = [
      {
        id: 'order-frozen',
        rider_id: VALID_RIDER_ID,
        rider_earning: 98,
        rider_base_pay: 66,
        rider_return_pay: 17,
        rider_peak_pay: 15,
        distance_km: 3.3,
        delivery_fee: 0,
        total_amount: 400,
        delivered_at: '2026-06-15T10:00:00.000Z',
      },
      {
        id: 'order-legacy',
        rider_id: VALID_RIDER_ID,
        rider_earning: null,
        distance_km: 3.3,
        delivery_fee: 10,
        total_amount: 410,
        delivered_at: '2026-06-15T11:00:00.000Z',
      },
    ];

    const ordersChain: Record<string, unknown> = {
      select: () => ordersChain,
      is: () => ordersChain,
      eq: () => ordersChain,
      not: () => ordersChain,
      gte: () => ordersChain,
      lte: () => ordersChain,
      order: () => Promise.resolve({ data: mockOrders, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
    };

    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });

    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(true);
    // Frozen: base 66 + return 17 + peak 15 = 98.
    // Legacy fallback: round(3.3 * 20) = 66 from rider config, not customer fee 10.
    expect(supabaseMocks.mockRpc).toHaveBeenCalledTimes(1);
    expect(supabaseMocks.mockRpc).toHaveBeenCalledWith('settle_rider_week_with_penalties', {
      p_rider_id: VALID_RIDER_ID,
      p_week_start: '2026-06-15',
      p_week_end: '2026-06-21',
      p_total_deliveries: 2,
      p_total_earnings: 164,
      p_total_bonus: 0,
      p_notes: null,
      p_delivered_base_pay: 132,
      p_delivered_return_pay: 17,
      p_delivered_peak_pay: 15,
    });
  });

  it('refuses the settlement loudly when a delivered order has NULL earning AND no distance', async () => {
    const mockOrders = [
      { id: 'order-good', rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T10:00:00.000Z' },
      { id: 'order-broken', rider_id: VALID_RIDER_ID, rider_earning: null, distance_km: null, delivered_at: '2026-06-15T11:00:00.000Z' },
    ];

    const ordersChain: Record<string, unknown> = {
      select: () => ordersChain,
      is: () => ordersChain,
      eq: () => ordersChain,
      not: () => ordersChain,
      gte: () => ordersChain,
      lte: () => ordersChain,
      order: () => Promise.resolve({ data: mockOrders, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
    };

    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('order-broken');
    expect(result.error).toContain('rider_earning');
    // Money must never move while the week is unreconcilable.
    expect(supabaseMocks.mockRpc).not.toHaveBeenCalled();
  });

  it('BUG-044: surfaces an error when the settle RPC fails instead of a racy read-modify-write', async () => {
    const mockOrders = [
      { rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T10:00:00.000Z' },
    ];

    const ordersChain: Record<string, unknown> = {
      select: () => ordersChain,
      is: () => ordersChain,
      eq: () => ordersChain,
      not: () => ordersChain,
      gte: () => ordersChain,
      lte: () => ordersChain,
      order: () => Promise.resolve({ data: mockOrders, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
    };

    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      upsert: () => settlementChain,
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    let updatedAmount: number | null = null;
    const ridersChain = {
      select: () => ridersChain,
      update: (values: Record<string, unknown>) => {
        updatedAmount = values.total_settled as number;
        return ridersChain;
      },
      eq: () => ridersChain,
      single: () => Promise.resolve({ data: { total_settled: 0 }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'rider_settlements') return settlementChain;
      if (table === 'riders') return ridersChain;
      return emptyChain;
    });

    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: { message: 'RPC failed' } });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('settlement balance');
    expect(updatedAmount).toBeNull();
  });

  it('should reject when admin session is invalid', async () => {
    mocks.mockVerifyAdminSession.mockResolvedValue({ success: false, error: 'Unauthorized' });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(false);
  });

  it('should reject with missing riderId', async () => {
    const result = await settleWeeklyPayout({
      riderId: '',
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(false);
  });

  it('should reject settlement if the rider has active orders in flight', async () => {
    const activeOrdersChain = {
      select: () => activeOrdersChain,
      is: () => activeOrdersChain,
      eq: () => activeOrdersChain,
      not: () => Promise.resolve({ data: [{ id: 'active-order-1' }], error: null }),
      gte: () => activeOrdersChain,
      lte: () => activeOrdersChain,
      order: () => Promise.resolve({ data: [{ rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-06-15T10:00:00.000Z' }], error: null }),
    };

    const overlapChain = {
      select: () => overlapChain,
      eq: () => overlapChain,
      neq: () => overlapChain,
      lt: () => overlapChain,
      gt: () => overlapChain,
      limit: () => Promise.resolve({ data: [], error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return activeOrdersChain;
      if (table === 'rider_settlements') return overlapChain;
      return emptyChain;
    });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(false);
    expect(result.error).toContain('active orders in flight');
  });

  it('passes gross weekly earnings to the atomic RPC and leaves penalties to the DB', async () => {
    const mockOrders = [
      { rider_id: VALID_RIDER_ID, rider_earning: 10, distance_km: 1, delivered_at: '2026-06-15T10:00:00.000Z' },
    ];
    const mockReturnRows = [
      { id: 'ret1', status: 'returned', return_leg_earning: 20, penalty_amount: 50 },
      { id: 'ret2', status: 'force_closed', return_leg_earning: 30, penalty_amount: 20 },
    ];

    const ordersChain: Record<string, unknown> = {
      select: () => ordersChain,
      is: () => ordersChain,
      eq: () => ordersChain,
      not: () => ordersChain,
      gte: () => ordersChain,
      lte: () => ordersChain,
      order: () => Promise.resolve({ data: mockOrders, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
    };

    const orderReturnsChain = {
      select: () => orderReturnsChain,
      eq: () => orderReturnsChain,
      in: () => orderReturnsChain,
      gte: () => orderReturnsChain,
      gt: () => orderReturnsChain,
      lte: () => Promise.resolve({ data: mockReturnRows, error: null }),
      is: () => Promise.resolve({
        data: [
          { id: 'ret1', penalty_amount: 50 },
          { id: 'ret2', penalty_amount: 20 },
        ],
        error: null,
      }),
    };

    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'order_returns') return orderReturnsChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });

    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(true);
    // Gross = delivered 10 + returned leg 20. The ₹70 of penalties is never
    // folded into total_earnings/total_amount by the app: the atomic RPC
    // deducts it once, floors cash at 0 and carries the shortfall to debt.
    expect(supabaseMocks.mockRpc).toHaveBeenCalledWith('settle_rider_week_with_penalties', {
      p_rider_id: VALID_RIDER_ID,
      p_week_start: '2026-06-15',
      p_week_end: '2026-06-21',
      p_total_deliveries: 1,
      p_total_earnings: 30,
      p_total_bonus: 0,
      p_notes: null,
      p_delivered_base_pay: 10,
      p_delivered_return_pay: 0,
      p_delivered_peak_pay: 0,
    });
  });
});

describe('settleWeeklyPayout window validation (F5)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockVerifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
    supabaseMocks.mockRpc.mockResolvedValue({ error: null });
  });

  it('rejects a non-Monday weekStart', async () => {
    const result = await settleWeeklyPayout({ riderId: VALID_RIDER_ID, weekStart: '2026-09-29', weekEnd: '2026-10-05' });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Monday/);
    expect(supabaseMocks.mockFrom).not.toHaveBeenCalled();
    expect(supabaseMocks.mockRpc).not.toHaveBeenCalled();
  });

  it('rejects an overlapping settled week before the RPC', async () => {
    const overlappingChain = {
      select: () => overlappingChain,
      eq: () => overlappingChain,
      neq: () => overlappingChain,
      lt: () => overlappingChain,
      gt: () => overlappingChain,
      limit: () => Promise.resolve({ data: [{ id: 's1' }], error: null }),
      is: () => overlappingChain,
      gte: () => overlappingChain,
      lte: () => overlappingChain,
      order: () => Promise.resolve({ data: [], error: null }),
      not: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };
    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'rider_settlements') return overlappingChain;
      // orders fallback — should not be reached after F5 fix, but provides chain for RED
      return overlappingChain;
    });

    const result = await settleWeeklyPayout({ riderId: VALID_RIDER_ID, weekStart: '2026-09-28', weekEnd: '2026-10-04' });
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/overlap/i);
    expect(supabaseMocks.mockRpc).not.toHaveBeenCalled();
  });

  it('same-key re-settle (self-overlap) is allowed to converge via delta', async () => {
    const mockOrders = [
      { rider_id: VALID_RIDER_ID, rider_earning: 41, distance_km: 2.0, delivered_at: '2026-09-28T10:00:00.000Z' },
    ];

    const ordersChain: Record<string, unknown> = {
      select: () => ordersChain,
      is: () => ordersChain,
      eq: () => ordersChain,
      not: () => ordersChain,
      gte: () => ordersChain,
      lte: () => ordersChain,
      order: () => Promise.resolve({ data: mockOrders, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
    };

    // rider_settlements chain that returns [] for overlap (limit) and proper data for other calls
    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({ data: { id: 'settlement-1' }, error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });

    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({ riderId: VALID_RIDER_ID, weekStart: '2026-09-28', weekEnd: '2026-10-04' });
    expect(result.success).toBe(true);
    expect(supabaseMocks.mockRpc).toHaveBeenCalledTimes(1);
  });
});

describe('getRiderSettlementHistory', () => {
  const historyChain = (data: unknown, error: unknown = null) => {
    const chain = {
      select: () => chain,
      eq: () => chain,
      order: () => chain,
      limit: () => Promise.resolve({ data, error }),
    };
    return chain;
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockVerifyRiderToken.mockResolvedValue({
      success: true,
      session: { id: VALID_RIDER_ID },
    });
  });

  it('returns rider-scoped settlement rows newest first', async () => {
    const rows = [
      { week_start: '2026-11-02', week_end: '2026-11-08', total_amount: 69, total_deliveries: 5, settled_at: '2026-11-06T12:25:51.000Z', notes: null },
      { week_start: '2026-10-12', week_end: '2026-10-18', total_amount: 1313, total_deliveries: 24, settled_at: '2026-10-18T10:00:00.000Z', notes: 'cash' },
    ];
    supabaseMocks.mockFrom.mockReturnValue(historyChain(rows));

    const result = await getRiderSettlementHistory('valid_token', VALID_RIDER_ID, 8);

    expect(result.success).toBe(true);
    expect(result.data).toEqual(rows);
    expect(supabaseMocks.mockFrom).toHaveBeenCalledWith('rider_settlements');
  });

  it('rejects a session whose rider id does not match', async () => {
    mocks.mockVerifyRiderToken.mockResolvedValue({
      success: true,
      session: { id: 'different-rider-id' },
    });

    const result = await getRiderSettlementHistory('valid_token', VALID_RIDER_ID, 8);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Unauthorized/i);
    expect(supabaseMocks.mockFrom).not.toHaveBeenCalled();
  });

  it('rejects invalid input without querying', async () => {
    const result = await getRiderSettlementHistory('', 'not-a-uuid');

    expect(result.success).toBe(false);
    expect(supabaseMocks.mockFrom).not.toHaveBeenCalled();
  });
});

describe('getSettlementHistory', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockVerifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
  });

  it('returns cash paid, penalties applied and carried debt per settlement', async () => {
    // Week 1 could not absorb a ₹410 penalty: ₹0 cash paid, ₹145 carried debt.
    // Week 2 earned ₹200 and absorbed the carried debt, leaving ₹55 cash paid.
    const settlements = [
      {
        id: 'settlement-2', rider_id: VALID_RIDER_ID, week_start: '2026-01-12',
        week_end: '2026-01-18', total_deliveries: 2, total_earnings: 200,
        total_bonus: 0, total_amount: 55, settled_at: '2026-01-18T10:00:00.000Z',
        delivered_base_pay: 0, delivered_return_pay: 0, delivered_peak_pay: 0,
        notes: null, riders: { name: 'Rider One', phone: '1' },
      },
      {
        id: 'settlement-1', rider_id: VALID_RIDER_ID, week_start: '2026-01-05',
        week_end: '2026-01-11', total_deliveries: 1, total_earnings: 265,
        total_bonus: 0, total_amount: 0, settled_at: '2026-01-11T10:00:00.000Z',
        delivered_base_pay: 0, delivered_return_pay: 0, delivered_peak_pay: 0,
        notes: null, riders: { name: 'Rider One', phone: '1' },
      },
    ];

    const settlementsChain = {
      select: () => settlementsChain,
      order: () => settlementsChain,
      range: () => Promise.resolve({ data: settlements, error: null }),
    };
    const penaltiesChain = {
      select: () => penaltiesChain,
      in: () => penaltiesChain,
      order: () => penaltiesChain,
      range: () => Promise.resolve({
        data: [
          { id: 'penalty-1', penalty_applied_settlement_id: 'settlement-1', penalty_amount: 410 },
        ],
        error: null,
      }),
    };
    const requestsChain = {
      select: () => requestsChain,
      eq: () => requestsChain,
      order: () => requestsChain,
      range: () => Promise.resolve({ data: [], error: null }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'rider_settlements') return settlementsChain;
      if (table === 'rider_settlement_requests') return requestsChain;
      return penaltiesChain;
    });

    const result = await getSettlementHistory();
    expect(result.success).toBe(true);

    const entries = result.data as Array<Record<string, unknown>>;
    const week1 = entries.find((row) => row.id === 'settlement-1')!;
    const week2 = entries.find((row) => row.id === 'settlement-2')!;

    expect(week1).toMatchObject({
      cash_paid: 0,
      penalties_applied: 410,
      debt_carried: 145,
      delivered_base_pay: 0,
      delivered_return_pay: 0,
      delivered_peak_pay: 0,
    });
    expect(week2).toMatchObject({
      cash_paid: 55,
      penalties_applied: 0,
      debt_carried: 0,
      delivered_base_pay: 0,
      delivered_return_pay: 0,
      delivered_peak_pay: 0,
    });
  });

  it('passes snapshotted delivered base, return, and peak pay sums to settle_rider_week_with_penalties', async () => {
    mocks.mockVerifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
    const mockOrders = [
      {
        id: 'o-1',
        rider_id: VALID_RIDER_ID,
        rider_earning: 67,
        rider_base_pay: 40,
        rider_return_pay: 12,
        rider_peak_pay: 15,
        distance_km: 4.0,
        delivered_at: '2026-06-15T10:00:00.000Z',
      },
      {
        id: 'o-2',
        rider_id: VALID_RIDER_ID,
        rider_earning: 30,
        rider_base_pay: null,
        rider_return_pay: null,
        rider_peak_pay: null,
        distance_km: 2.5,
        delivered_at: '2026-06-15T12:00:00.000Z',
      },
    ];

    const ordersChain: Record<string, unknown> = {
      select: () => ordersChain,
      is: () => ordersChain,
      eq: () => ordersChain,
      not: () => ordersChain,
      gte: () => ordersChain,
      lte: () => ordersChain,
      order: () => Promise.resolve({ data: mockOrders, error: null }),
      then: (resolve: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(resolve),
    };
    const settlementChain = {
      select: () => settlementChain,
      eq: () => settlementChain,
      neq: () => settlementChain,
      lt: () => settlementChain,
      gt: () => settlementChain,
      limit: () => Promise.resolve({ data: [], error: null }),
      maybeSingle: () => Promise.resolve({ data: null, error: null }),
      single: () => Promise.resolve({
        data: {
          id: 'settlement-1',
          delivered_base_pay: 70,
          delivered_return_pay: 12,
          delivered_peak_pay: 15,
        },
        error: null,
      }),
    };

    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'orders') return ordersChain;
      if (table === 'rider_settlements') return settlementChain;
      return emptyChain;
    });
    supabaseMocks.mockRpc.mockResolvedValueOnce({ error: null });

    const result = await settleWeeklyPayout({
      riderId: VALID_RIDER_ID,
      weekStart: '2026-06-15',
      weekEnd: '2026-06-21',
    });

    expect(result.success).toBe(true);
    expect(supabaseMocks.mockRpc).toHaveBeenCalledWith('settle_rider_week_with_penalties', {
      p_rider_id: VALID_RIDER_ID,
      p_week_start: '2026-06-15',
      p_week_end: '2026-06-21',
      p_total_deliveries: 2,
      p_total_earnings: 97,
      p_total_bonus: 0,
      p_notes: null,
      p_delivered_base_pay: 70,
      p_delivered_return_pay: 12,
      p_delivered_peak_pay: 15,
    });
  });

  it('fails closed when the applied-penalty read fails', async () => {
    const settlementsChain = {
      select: () => settlementsChain,
      order: () => settlementsChain,
      range: () => Promise.resolve({
        data: [{ id: 'settlement-1', rider_id: VALID_RIDER_ID, week_start: '2026-01-05', total_earnings: 0, total_amount: 0 }],
        error: null,
      }),
    };
    const penaltiesChain = {
      select: () => penaltiesChain,
      in: () => penaltiesChain,
      order: () => penaltiesChain,
      range: () => Promise.resolve({ data: null, error: { message: 'boom' } }),
    };

    supabaseSettlementsMock(settlementsChain, penaltiesChain);

    const result = await getSettlementHistory();

    expect(result.success).toBe(false);
    expect(result.error).toBe('boom');
  });

  function supabaseSettlementsMock(
    settlementsChain: Record<string, unknown>,
    penaltiesChain: Record<string, unknown>,
    requests: unknown[] = [],
  ) {
    const requestsChain = {
      select: () => requestsChain,
      eq: () => requestsChain,
      order: () => requestsChain,
      range: () => Promise.resolve({ data: requests, error: null }),
    };
    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'rider_settlements') return settlementsChain;
      if (table === 'rider_settlement_requests') return requestsChain;
      return penaltiesChain;
    });
  }

  it('merges confirmed ledger settlements with legacy rows and skips mirrored legacy rows', async () => {
    let settlementQuery: 'list' | 'detail' = 'list';
    const settlementsChain = {
      select: () => settlementsChain,
      order: () => settlementsChain,
      in: () => {
        settlementQuery = 'detail';
        return settlementsChain;
      },
      range: () => Promise.resolve({
        data: settlementQuery === 'detail'
          ? [{
              id: 'legacy-mirrored',
              week_start: '2026-01-05',
              week_end: '2026-01-11',
              total_deliveries: 3,
              delivered_base_pay: 90,
              delivered_return_pay: 6,
              delivered_peak_pay: 4,
            }]
          : [
              {
                id: 'legacy-mirrored', rider_id: VALID_RIDER_ID, week_start: '2026-01-05',
                week_end: '2026-01-11', total_deliveries: 1, total_earnings: 100,
                total_bonus: 0, total_amount: 50, settled_at: '2026-01-11T10:00:00.000Z',
                notes: null, riders: { name: 'Rider One', phone: '1' },
              },
              {
                id: 'legacy-only', rider_id: VALID_RIDER_ID, week_start: '2025-12-29',
                week_end: '2026-01-04', total_deliveries: 2, total_earnings: 200,
                total_bonus: 0, total_amount: 150, settled_at: '2026-01-04T10:00:00.000Z',
                notes: null, riders: { name: 'Rider One', phone: '1' },
              },
            ],
        error: null,
      }),
    };
    const allocationsChain = {
      select: () => allocationsChain,
      in: () => allocationsChain,
      eq: () => allocationsChain,
      order: () => allocationsChain,
      range: () => Promise.resolve({
        data: [
          { settlement_id: 'req-1', rider_earnings: { earned_at: '2026-01-06T10:00:00.000Z' } },
          { settlement_id: 'req-1', rider_earnings: { earned_at: '2026-01-10T10:00:00.000Z' } },
        ],
        error: null,
      }),
    };
    const penaltiesChain = {
      select: () => penaltiesChain,
      in: () => penaltiesChain,
      order: () => penaltiesChain,
      range: () => Promise.resolve({ data: [], error: null }),
    };
    supabaseSettlementsMock(settlementsChain, penaltiesChain, [{
      id: 'req-1',
      rider_id: VALID_RIDER_ID,
      origin: 'legacy_cutover',
      legacy_settlement_id: 'legacy-mirrored',
      earnings_total: 100,
      penalties_total: 20,
      debt_in: 0,
      debt_recovered: 0,
      debt_out: 0,
      cash_amount: 80,
      notes: 'mirrored',
      confirmed_at: '2026-01-11T10:00:00.000Z',
      riders: { name: 'Rider One', phone: '1' },
    }]);
    const baseImpl = supabaseMocks.mockFrom.getMockImplementation()!;
    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'rider_settlement_allocations') return allocationsChain;
      return baseImpl(table);
    });

    const result = await getSettlementHistory();
    expect(result.success).toBe(true);
    const entries = result.data as Array<Record<string, unknown>>;
    expect(entries.some((row) => row.id === 'legacy-mirrored')).toBe(false);
    expect(entries.some((row) => row.id === 'legacy-only')).toBe(true);
    const ledger = entries.find((row) => row.id === 'req-1')!;
    expect(ledger).toMatchObject({
      rider_id: VALID_RIDER_ID,
      week_start: '2026-01-05',
      week_end: '2026-01-11',
      total_deliveries: 3,
      delivered_base_pay: 90,
      delivered_return_pay: 6,
      delivered_peak_pay: 4,
      cash_paid: 80,
      penalties_applied: 20,
      debt_carried: 0,
      total_amount: 80,
      origin: 'legacy_cutover',
    });
  });

  it('derives live entry periods and component totals from covered earning facts', async () => {
    const settlementsChain = {
      select: () => settlementsChain,
      order: () => settlementsChain,
      range: () => Promise.resolve({ data: [], error: null }),
    };
    const penaltiesChain = {
      select: () => penaltiesChain,
      in: () => penaltiesChain,
      order: () => penaltiesChain,
      range: () => Promise.resolve({ data: [], error: null }),
    };
    const allocationsChain = {
      select: () => allocationsChain,
      in: () => allocationsChain,
      eq: () => allocationsChain,
      order: () => allocationsChain,
      range: () => Promise.resolve({
        data: [
          {
            settlement_id: 'req-live',
            amount: 100,
            rider_earnings: {
              earned_at: '2026-01-06T10:00:00.000Z',
              source_kind: 'delivery',
              base_pay: 80,
              return_pay: 10,
              peak_pay: 10,
            },
          },
          {
            settlement_id: 'req-live',
            amount: 50,
            rider_earnings: {
              earned_at: '2026-01-13T10:00:00.000Z',
              source_kind: 'delivery',
              base_pay: 50,
              return_pay: 0,
              peak_pay: 0,
            },
          },
          {
            settlement_id: 'req-live',
            amount: 25,
            rider_earnings: {
              earned_at: '2026-01-14T10:00:00.000Z',
              source_kind: 'return_leg',
              base_pay: null,
              return_pay: 25,
              peak_pay: null,
            },
          },
        ],
        error: null,
      }),
    };
    supabaseSettlementsMock(settlementsChain, penaltiesChain, [{
      id: 'req-live',
      rider_id: VALID_RIDER_ID,
      origin: 'live',
      legacy_settlement_id: null,
      earnings_total: 175,
      penalties_total: 20,
      debt_in: 0,
      debt_recovered: 0,
      debt_out: 0,
      cash_amount: 155,
      notes: 'live multi-period',
      confirmed_at: '2026-01-14T12:00:00.000Z',
      riders: { name: 'Rider One', phone: '1' },
    }]);
    const baseImpl = supabaseMocks.mockFrom.getMockImplementation()!;
    supabaseMocks.mockFrom.mockImplementation((table: string) => {
      if (table === 'rider_settlement_allocations') return allocationsChain;
      return baseImpl(table);
    });

    const result = await getSettlementHistory();
    expect(result.success).toBe(true);
    const entries = result.data as Array<Record<string, unknown>>;
    const live = entries.find((row) => row.id === 'req-live')!;
    expect(live).toMatchObject({
      week_start: '2026-01-05',
      week_end: '2026-01-18',
      total_deliveries: 2,
      delivered_base_pay: 130,
      delivered_return_pay: 10,
      delivered_peak_pay: 10,
      total_earnings: 175,
      cash_paid: 155,
      penalties_applied: 20,
      origin: 'live',
      periods: [
        { week_start: '2026-01-05', week_end: '2026-01-11', amount: 100 },
        { week_start: '2026-01-12', week_end: '2026-01-18', amount: 75 },
      ],
    });
  });
});

describe('getRiderSettlementOverview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.mockVerifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
  });

  const row = {
    rider_id: VALID_RIDER_ID,
    rider_name: 'Rider One',
    rider_phone: '1',
    pending_settlement_id: 'req-1',
  };

  it('fails closed when a pending snapshot cannot be read', async () => {
    supabaseMocks.mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'list_rider_settlement_positions') return { data: [row], error: null };
      return { data: null, error: { message: 'snapshot read failed' } };
    });
    const result = await getRiderSettlementOverview();
    expect(result).toEqual({ success: false, error: 'Could not load pending settlement details' });
  });

  it('fails closed when a pending snapshot is missing', async () => {
    supabaseMocks.mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'list_rider_settlement_positions') return { data: [row], error: null };
      return { data: null, error: null };
    });
    const result = await getRiderSettlementOverview();
    expect(result).toEqual({ success: false, error: 'Could not load pending settlement details' });
  });

  it('attaches the pending snapshot to its owner row', async () => {
    const snapshot = { id: 'req-1', cash_amount: 40, periods: [] };
    supabaseMocks.mockRpc.mockImplementation(async (fn: string) => {
      if (fn === 'list_rider_settlement_positions') return { data: [row], error: null };
      if (fn === 'get_rider_settlement_request_snapshot') return { data: snapshot, error: null };
      return { data: null, error: null };
    });
    const result = await getRiderSettlementOverview();
    expect(result.success).toBe(true);
    if (!result.success) return;
    const data = result.data as Array<Record<string, unknown>>;
    expect(data[0].pending).toEqual(snapshot);
  });
});

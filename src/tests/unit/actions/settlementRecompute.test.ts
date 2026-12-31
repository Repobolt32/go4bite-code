import { describe, it, expect, vi } from 'vitest';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { recomputeSettlement, run } = require('../../../../scripts/reconcile-settlements.js') as {
  recomputeSettlement: (orders: Array<{ rider_earning: number; delivered_at: string; batch_id: string | null }>) => {
    totalDeliveries: number;
    totalEarnings: number;
    totalBonus: number;
    totalAmount: number;
  };
  run: (args: {
    client: { query: (sql: string, params?: unknown[]) => Promise<{ rows?: unknown[]; rowCount?: number }> };
    fix: boolean;
    riderId?: string | null;
  }) => Promise<{ mismatches: unknown[]; fixed: number }>;
};

describe('HUNT-003 — settlement recompute pins the settleWeeklyPayout rules', () => {
  it('sums rider_earning and counts deliveries, with no bonus', () => {
    const r = recomputeSettlement([
      { rider_earning: 30, delivered_at: '2026-06-22T10:00:00+05:30', batch_id: null },
      { rider_earning: 40, delivered_at: '2026-06-22T11:00:00+05:30', batch_id: null },
    ]);
    expect(r).toEqual({ totalDeliveries: 2, totalEarnings: 70, totalBonus: 0, totalAmount: 70 });
  });

  it('counts both stops of a batch as deliveries and pays both', () => {
    const r = recomputeSettlement([
      { rider_earning: 40, delivered_at: '2026-06-22T10:00:00+05:30', batch_id: 'b1' },
      { rider_earning: 30, delivered_at: '2026-06-22T11:00:00+05:30', batch_id: 'b1' },
    ]);
    expect(r).toEqual({ totalDeliveries: 2, totalEarnings: 70, totalBonus: 0, totalAmount: 70 });
  });

  it('--check passes with zero drift and throws on drift', async () => {
    const okClient = { query: vi.fn().mockResolvedValue({ rows: [] }) };
    await expect(run({ client: okClient, fix: false })).resolves.toMatchObject({ fixed: 0 });

    const driftRow = {
      rider_id: 'r1',
      week_start: '2026-01-05',
      week_end: '2026-01-11',
      total_deliveries: 1,
      total_earnings: 100,
      total_bonus: 0,
      total_amount: 100,
      protected: true,
    };
    const driftClient = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: [driftRow] })
        .mockResolvedValueOnce({ rows: [{ rider_earning: 150, delivered_at: '2026-01-06T10:00:00+05:30', batch_id: null }] }),
    };
    await expect(run({ client: driftClient, fix: false })).rejects.toThrow(/drift detected/);
  });

  it('--fix is retired and preserves every stored legacy settlement row', async () => {
    const protectedRow = {
      rider_id: 'r1',
      week_start: '2026-01-05',
      week_end: '2026-01-11',
      total_deliveries: 1,
      total_earnings: 100,
      total_bonus: 0,
      total_amount: 100,
      protected: true,
    };
    const fixableRow = {
      ...protectedRow,
      rider_id: 'r2',
      total_amount: 90,
      protected: false,
    };
    const orders = [{ rider_earning: 150, delivered_at: '2026-01-06T10:00:00+05:30', batch_id: null }];
    const state = [protectedRow, fixableRow];
    const client = {
      query: vi
        .fn()
        .mockResolvedValueOnce({ rows: state })
        .mockResolvedValueOnce({ rows: orders })
        .mockResolvedValueOnce({ rows: orders }),
    };

    await expect(run({ client, fix: true })).rejects.toThrow(/FIX-RETIRED/);
    expect(state.map((r) => r.total_amount)).toEqual([100, 90]);
    expect(client.query).toHaveBeenCalledTimes(3);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  verifyAdminSession: vi.fn(),
  verifyRiderToken: vi.fn(),
  verifyRiderSession: vi.fn(),
  signRiderSession: vi.fn(),
  refreshRiderToken: vi.fn(),
  from: vi.fn(),
  rpc: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: mocks.verifyAdminSession,
  verifyRiderToken: mocks.verifyRiderToken,
  verifyRiderSession: mocks.verifyRiderSession,
  signRiderSession: mocks.signRiderSession,
  refreshRiderToken: mocks.refreshRiderToken,
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.from, rpc: mocks.rpc },
}));

import { getRiderEarningHistory } from '@/app/actions/riderActions';
import { getRiderSettlementOverview } from '@/app/actions/settlementActions';
import { getCurrentWeekRange } from '@/lib/weekRange';

const RIDER_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

const position = {
  rider_id: RIDER_ID,
  outstanding_earnings: 313,
  held_earnings: 0,
  held_count: 0,
  earnings_by_kind: { delivery: 215, cancelled_after_pickup: 49, return_leg: 49 },
  unapplied_penalties: 0,
  debt_outstanding: 0,
  cash_payable: 313,
  pending: null,
  last_payment: {
    id: 'pay-1',
    settlement_id: 'req-1',
    amount: 69,
    confirmed_at: '2026-01-11T10:00:00.000Z',
    confirmed_by: 'owner',
  },
  confirmed_paid_total: 69,
  confirmed_payments_count: 1,
};

const ownerRow = {
  rider_id: RIDER_ID,
  rider_name: 'Rider One',
  rider_phone: '1',
  is_online: true,
  period_deliveries: 2,
  period_base_pay: 168,
  period_return_pay: 27,
  period_peak_pay: 20,
  period_delivered_earnings: 215,
  period_cancelled_earnings: 49,
  period_return_leg_earnings: 49,
  period_earnings: 313,
  has_period_activity: true,
  outstanding_earnings: position.outstanding_earnings,
  held_earnings: position.held_earnings,
  unapplied_penalties: position.unapplied_penalties,
  debt_outstanding: position.debt_outstanding,
  cash_payable: position.cash_payable,
  can_reserve: true,
  pending_settlement_id: null,
  pending_cash: null,
  pending_earnings: null,
  pending_penalties: null,
  pending_debt_in: null,
  pending_debt_out: null,
  pending_created_at: null,
  pending_notes: null,
  last_payment_amount: position.last_payment.amount,
  last_payment_at: position.last_payment.confirmed_at,
  period_confirmed_cash: position.confirmed_paid_total,
};

const payment = {
  id: 'pay-1',
  settlement_id: 'req-1',
  amount: 69,
  confirmed_at: '2026-01-11T10:00:00.000Z',
  confirmed_by: 'owner',
  notes: 'cash',
  origin: 'live',
  earnings_total: 313,
  penalties_total: 0,
  debt_in: 0,
  debt_recovered: 0,
  debt_out: 0,
  periods: [{ week_start: '2026-01-05', week_end: '2026-01-11', amount: 69 }],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.verifyAdminSession.mockResolvedValue({ success: true, session: { role: 'admin' } });
  mocks.verifyRiderToken.mockResolvedValue({ success: true, session: { id: RIDER_ID } });
  const { weekStart } = getCurrentWeekRange();
  mocks.rpc.mockImplementation(async (fn: string) => {
    if (fn === 'list_rider_settlement_positions') {
      return { data: [ownerRow], error: null };
    }
    if (fn === 'get_rider_earning_activity_summary') {
      return {
        data: {
          days: [{
            date: weekStart,
            deliveredEarnings: 313,
            cancelledEarnings: 0,
            otherEarnings: 0,
            penaltyTotal: 0,
            netTotal: 313,
            deliveries: 2,
          }],
        },
        error: null,
      };
    }
    if (fn === 'get_rider_ledger_entries') return { data: { total: 0, entries: [] }, error: null };
    if (fn === 'get_rider_settlement_position') return { data: position, error: null };
    if (fn === 'get_rider_payment_history') return { data: { total: 1, payments: [payment] }, error: null };
    return { data: null, error: null };
  });
  mocks.from.mockImplementation((table: string) => {
    if (table === 'rider_settlements') {
      const chain = {
        select: () => chain,
        eq: () => chain,
        maybeSingle: () => Promise.resolve({ data: null, error: null }),
      };
      return chain;
    }
    if (table === 'order_returns') {
      const chain: Record<string, unknown> = {
        select: () => chain,
        eq: () => chain,
        gt: () => ({ is: () => ({ is: () => ({ is: () => Promise.resolve({ data: [], error: null }) }) }) }),
        in: () => ({
          gte: () => ({
            order: () => ({
              limit: () => Promise.resolve({ data: [], error: null }),
            }),
          }),
        }),
      };
      return chain;
    }
    return {};
  });
});

describe('rider/owner settlement parity', () => {
  it('derives owner and rider balances from the same authoritative ledger position', async () => {
    const riderResponse = await getRiderEarningHistory(RIDER_ID, 'valid_token');
    expect(riderResponse.success).toBe(true);
    const riderResult = riderResponse.data!;
    const ownerResult = await getRiderSettlementOverview();
    expect(ownerResult.success).toBe(true);
    const owner = (ownerResult.data as Array<typeof ownerRow>).find((row) => row.rider_id === RIDER_ID)!;

    expect(owner.cash_payable).toBe(riderResult.position?.cash_payable);
    expect(owner.outstanding_earnings).toBe(riderResult.position?.outstanding_earnings);
    expect(owner.unapplied_penalties).toBe(riderResult.position?.unapplied_penalties);
    expect(owner.debt_outstanding).toBe(riderResult.position?.debt_outstanding);
    expect(owner.last_payment_amount).toBe(riderResult.paymentHistory[0].amount);
    expect(owner.period_confirmed_cash).toBe(riderResult.position?.confirmed_paid_total);
    expect(owner.pending_settlement_id).toBe(riderResult.position?.pending?.id ?? null);
  });
});

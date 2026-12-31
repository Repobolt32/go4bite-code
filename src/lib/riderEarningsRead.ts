import { supabaseAdmin } from '@/lib/supabaseAdmin';

import { logger } from '@/lib/logger';
import { getCurrentMonthRange, getCurrentWeekRange } from '@/lib/weekRange';
import { fetchUnappliedPenalties } from '@/lib/riderDashboardRead';
import type {
  RiderLedgerPage,
  RiderPaymentHistory,
  RiderSettlementPosition,
} from '@/lib/settlementLedger';
import { normalizeDebtHistory, type RiderDebtHistory } from '@/lib/debtAdjustments';

export interface EarningsBucket {
  deliveredEarnings: number;
  cancelledEarnings: number;
  otherEarnings: number;
  penaltyTotal: number;
  netTotal: number;
  deliveries: number;
}

export interface EarningsDay extends EarningsBucket {
  date: string;
}

export interface EarningsWeek extends EarningsBucket {
  startDate: string;
  endDate: string;
  label: string;
}

export interface PenaltyItem {
  id: string;
  orderId: string;
  reference: string | null;
  at: string;
  amount: number;
  reason: string | null;
}

export interface ActivityOrder {
  orderId: string;
  reference: string | null;
  at: string;
  amount: number;
}

export interface RiderEarningsSettlement {
  settledAmount: number;
  settledAt: string | null;
  notes: string | null;
  /** Penalties this settlement applied, including ones confirmed in earlier weeks. */
  penaltiesApplied: number;
  /** Carried debt this settlement absorbed before paying any cash (ADR-0002 D2). */
  debtAbsorbed: number;
}

export interface RiderEarningsSummary {
  weekDays: EarningsDay[];
  monthWeeks: EarningsWeek[];
  penalties: PenaltyItem[];
  recentOrders: ActivityOrder[];
  /** Cancelled-after-pickup orders whose frozen earning paid the rider. */
  cancelledOrders: ActivityOrder[];
  settlement: RiderEarningsSettlement | null;
  /** riders.outstanding_penalty_debt — positive means the rider owes the owner. */
  outstandingPenaltyDebt: number;
  /** Every rider-wide penalty the next settlement will deduct (unapplied). */
  unappliedPenaltyTotal: number;
  /** Authoritative all-period settlement position shared with the owner view. */
  position: RiderSettlementPosition | null;
  /** Confirmed settlement history (newest first) with the periods it covered. */
  paymentHistory: RiderPaymentHistory['payments'];
  paymentHistoryTotal: number;
  /** Authoritative debt balance and read-only movement history shared with owner. */
  debtHistory: RiderDebtHistory;
}

export type RiderEarningsResponse =
  | { success: true; data: RiderEarningsSummary }
  | { success: false; error: string };

interface RiderReturnRow {
  id: string;
  order_id: string;
  status: string;
  return_leg_earning: number | null;
  penalty_amount: number | null;
  penalty_reason: string | null;
  confirmed_at: string | null;
  orders: { friendly_id: string | null } | { friendly_id: string | null }[] | null;
}

function eachDate(startDate: string, endDate: string): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${startDate}T00:00:00Z`);
  const end = new Date(`${endDate}T00:00:00Z`);
  while (cursor <= end) {
    dates.push(cursor.toISOString().slice(0, 10));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

function emptyEarningsBucket(): EarningsBucket {
  return {
    deliveredEarnings: 0,
    cancelledEarnings: 0,
    otherEarnings: 0,
    penaltyTotal: 0,
    netTotal: 0,
    deliveries: 0,
  };
}

function addBuckets(target: EarningsBucket, source: EarningsBucket): void {
  target.deliveredEarnings += source.deliveredEarnings;
  target.cancelledEarnings += source.cancelledEarnings;
  target.otherEarnings += source.otherEarnings;
  target.penaltyTotal += source.penaltyTotal;
  target.netTotal += source.netTotal;
  target.deliveries += source.deliveries;
}

interface ReturnsReadResult {
  rows: RiderReturnRow[];
  error: { message: string } | null;
}

async function fetchRiderReturns(riderId: string, windowStartIso: string): Promise<ReturnsReadResult> {
  const { data, error } = await supabaseAdmin
    .from('order_returns')
    .select('id, order_id, status, return_leg_earning, penalty_amount, penalty_reason, confirmed_at, orders(friendly_id)')
    .eq('rider_id', riderId)
    .in('status', ['returned', 'force_closed'])
    .gte('confirmed_at', windowStartIso)
    .order('confirmed_at', { ascending: false })
    .limit(50);

  if (error) return { rows: [], error };
  return { rows: (data ?? []) as unknown as RiderReturnRow[], error: null };
}

function joinedFriendlyId(joined: RiderReturnRow['orders']): string | null {
  if (Array.isArray(joined)) return joined[0]?.friendly_id ?? null;
  return joined?.friendly_id ?? null;
}

/**
 * Post-auth rider earnings history read shared between `getRiderEarningHistory`
 * (Server Action) and `GET /api/rider/earnings` (abortable HTTP route).
 */
export interface RiderEarningsReadOptions {
  ledgerLimit?: number;
  ledgerOffset?: number;
  paymentLimit?: number;
  paymentOffset?: number;
}

function clampReadInteger(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value == null || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

export async function readRiderEarningsHistory(
  riderId: string,
  options: RiderEarningsReadOptions = {},
): Promise<RiderEarningsResponse> {
  const ledgerLimit = clampReadInteger(options.ledgerLimit, 100, 1, 100);
  const ledgerOffset = clampReadInteger(options.ledgerOffset, 0, 0, Number.MAX_SAFE_INTEGER);
  const paymentLimit = clampReadInteger(options.paymentLimit, 20, 1, 100);
  const paymentOffset = clampReadInteger(options.paymentOffset, 0, 0, Number.MAX_SAFE_INTEGER);
  const { weekStart, weekEnd } = getCurrentWeekRange();
  const { monthStart, monthEnd } = getCurrentMonthRange();
  const windowStartDate = weekStart < monthStart ? weekStart : monthStart;
  const windowStartIso = new Date(`${windowStartDate}T00:00:00+05:30`).toISOString();

  const [
    activityRes,
    entriesRes,
    positionRes,
    paymentsRes,
    settlementRes,
    penaltiesRes,
    returnsRes,
    debtHistoryRes,
  ] = await Promise.all([
    supabaseAdmin.rpc('get_rider_earning_activity_summary', {
      p_rider_id: riderId,
      p_start: windowStartDate,
      p_end: monthEnd,
    }),
    supabaseAdmin.rpc('get_rider_ledger_entries', {
      p_rider_id: riderId,
      p_limit: ledgerLimit,
      p_offset: ledgerOffset,
    }),
    supabaseAdmin.rpc('get_rider_settlement_position', { p_rider_id: riderId }),
    supabaseAdmin.rpc('get_rider_payment_history', {
      p_rider_id: riderId,
      p_limit: paymentLimit,
      p_offset: paymentOffset,
    }),
    supabaseAdmin
      .from('rider_settlements')
      .select('id, total_earnings, total_amount, settled_at, notes')
      .eq('rider_id', riderId)
      .eq('week_start', weekStart)
      .maybeSingle(),
    fetchUnappliedPenalties(riderId),
    fetchRiderReturns(riderId, windowStartIso),
    supabaseAdmin.rpc('get_rider_debt_history', {
      p_rider_id: riderId,
      p_limit: 100,
      p_offset: 0,
    }),
  ]);

  if (activityRes.error) {
    logger.error('readRiderEarningsHistory: activity summary failed', activityRes.error);
    return { success: false, error: 'Could not load earnings' };
  }
  if (entriesRes.error) {
    logger.error('readRiderEarningsHistory: ledger entries failed', entriesRes.error);
    return { success: false, error: 'Could not load earnings' };
  }
  if (positionRes.error) {
    logger.error('readRiderEarningsHistory: settlement position failed', positionRes.error);
    return { success: false, error: 'Could not load earnings' };
  }
  if (paymentsRes.error) {
    logger.error('readRiderEarningsHistory: payment history failed', paymentsRes.error);
    return { success: false, error: 'Could not load earnings' };
  }
  if (settlementRes.error) {
    logger.error('readRiderEarningsHistory: settlement read failed', settlementRes.error);
    return { success: false, error: 'Could not load earnings' };
  }
  if (penaltiesRes.error) {
    logger.error('readRiderEarningsHistory: unapplied penalties read failed', penaltiesRes.error);
    return { success: false, error: 'Could not load earnings' };
  }
  if (returnsRes.error) {
    logger.error('readRiderEarningsHistory: returns read failed', returnsRes.error);
    return { success: false, error: 'Could not load earnings' };
  }
  if (debtHistoryRes.error) {
    logger.error('readRiderEarningsHistory: debt history read failed', debtHistoryRes.error);
    return { success: false, error: 'Could not load earnings' };
  }

  const activityData = (activityRes.data ?? { days: [] }) as unknown as {
    days: Array<{ date: string } & EarningsBucket>;
  };
  const ledgerPage = (entriesRes.data ?? { total: 0, entries: [] }) as unknown as RiderLedgerPage;
  const position = (positionRes.data ?? null) as unknown as RiderSettlementPosition | null;
  const paymentHistory = (paymentsRes.data ?? { total: 0, payments: [] }) as unknown as RiderPaymentHistory;
  const debtHistory = normalizeDebtHistory(debtHistoryRes.data, riderId);
  const settlementRow = settlementRes.data as {
    id: string;
    total_earnings: number | null;
    total_amount: number | null;
    settled_at: string | null;
    notes: string | null;
  } | null;

  // Penalties are applied by the settlement that deducted them, not by the
  // week they were confirmed in (ADR-0002 D4). Read the applied markers so an
  // older penalty deducted from this settlement is still visible.
  let penaltiesApplied = 0;
  if (settlementRow) {
    const { data: appliedPenaltyRows, error: appliedPenaltiesError } = await supabaseAdmin
      .from('order_returns')
      .select('penalty_amount')
      .eq('penalty_applied_settlement_id', settlementRow.id);

    if (appliedPenaltiesError) {
      logger.error('readRiderEarningsHistory: applied penalties read failed', appliedPenaltiesError);
      return { success: false, error: 'Could not load earnings' };
    }

    penaltiesApplied = (appliedPenaltyRows ?? []).reduce(
      (sum: number, row: { penalty_amount: number | null }) =>
        sum + Number(row.penalty_amount ?? 0),
      0,
    );
  }


  const dayBuckets = new Map<string, EarningsBucket>();
  for (const day of activityData.days) {
    dayBuckets.set(day.date, {
      deliveredEarnings: Number(day.deliveredEarnings ?? 0),
      cancelledEarnings: Number(day.cancelledEarnings ?? 0),
      otherEarnings: Number(day.otherEarnings ?? 0),
      penaltyTotal: Number(day.penaltyTotal ?? 0),
      netTotal: Number(day.netTotal ?? 0),
      deliveries: Number(day.deliveries ?? 0),
    });
  }
  for (const date of eachDate(windowStartDate, monthEnd)) {
    if (!dayBuckets.has(date)) dayBuckets.set(date, emptyEarningsBucket());
  }

  const weekDays: EarningsDay[] = eachDate(weekStart, weekEnd).map((date) => ({
    date,
    ...(dayBuckets.get(date) ?? emptyEarningsBucket()),
  }));

  const monthWeekMap = new Map<string, EarningsWeek>();
  for (const date of eachDate(monthStart, monthEnd)) {
    const day = new Date(`${date}T00:00:00Z`);
    const dayOfWeek = day.getUTCDay();
    const mondayOffset = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    const monday = new Date(day);
    monday.setUTCDate(day.getUTCDate() - mondayOffset);
    const weekKey = monday.toISOString().slice(0, 10);
    const bucket = dayBuckets.get(date) ?? emptyEarningsBucket();
    const existing = monthWeekMap.get(weekKey);

    if (existing) {
      existing.endDate = date;
      addBuckets(existing, bucket);
    } else {
      monthWeekMap.set(weekKey, {
        startDate: date,
        endDate: date,
        label: '',
        ...bucket,
      });
    }
  }

  const monthWeeks: EarningsWeek[] = Array.from(monthWeekMap.values())
    .sort((a, b) => a.startDate.localeCompare(b.startDate))
    .map((week, index) => ({ ...week, label: `W${index + 1}` }));

  const penalties: PenaltyItem[] = (returnsRes.rows ?? [])
    .filter((row) => row.confirmed_at != null && Number(row.penalty_amount ?? 0) > 0)
    .slice(0, 50)
    .map((row) => ({
      id: row.id,
      orderId: row.order_id,
      reference: joinedFriendlyId(row.orders),
      at: row.confirmed_at as string,
      amount: Number(row.penalty_amount ?? 0),
      reason: row.penalty_reason,
    }));

  const recentOrders: ActivityOrder[] = ledgerPage.entries
    .filter((entry) => entry.source_kind === 'delivery' && entry.earned_at != null)
    .slice(0, 20)
    .map((entry) => ({
      orderId: entry.order_id ?? entry.source_id,
      reference: entry.reference,
      at: entry.earned_at as string,
      amount: Number(entry.amount ?? 0),
    }));

  const cancelledOrders: ActivityOrder[] = ledgerPage.entries
    .filter(
      (entry) =>
        entry.source_kind === 'cancelled_after_pickup' &&
        entry.earned_at != null &&
        Number(entry.amount ?? 0) > 0,
    )
    .slice(0, 20)
    .map((entry) => ({
      orderId: entry.order_id ?? entry.source_id,
      reference: entry.reference,
      at: entry.earned_at as string,
      amount: Number(entry.amount ?? 0),
    }));

  // Cash paid never exceeds earnings minus applied penalties, so whatever the
  // settlement could not pay out was carried debt absorbed from earlier weeks
  // (ADR-0002 D2: cash = max(0, earnings - penalties - carried debt)).
  const debtAbsorbed = settlementRow
    ? Math.max(
        0,
        Math.round(
          (Number(settlementRow.total_earnings ?? 0) -
            penaltiesApplied -
            Number(settlementRow.total_amount ?? 0)) *
            100,
        ) / 100,
      )
    : 0;

  const settlement: RiderEarningsSettlement | null = settlementRow
    ? {
        settledAmount: Number(settlementRow.total_amount ?? 0),
        settledAt: settlementRow.settled_at,
        notes: settlementRow.notes,
        penaltiesApplied,
        debtAbsorbed,
      }
    : null;

  const unappliedPenaltyTotal = position
    ? Number(position.unapplied_penalties ?? 0)
    : penaltiesRes.rows.reduce((sum, row) => sum + Number(row.penalty_amount ?? 0), 0);

  return {
    success: true,
    data: {
      weekDays,
      monthWeeks,
      penalties,
      recentOrders,
      cancelledOrders,
      settlement,
      outstandingPenaltyDebt: position
        ? Number(position.debt_outstanding ?? 0)
        : debtHistory.balance,
      unappliedPenaltyTotal,
      position,
      paymentHistory: paymentHistory.payments ?? [],
      paymentHistoryTotal: Number(paymentHistory.total ?? 0),
      debtHistory,
    },
  };
}

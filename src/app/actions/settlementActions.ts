'use server';

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { verifyAdminSession, verifyRiderSession, verifyRiderToken } from '@/lib/auth';
import { isValidUUID } from '@/lib/validation';
import {
  computeSettlementBreakdown,
  DEFAULT_RIDER_PAYOUT,
  hasSettlementActivity,
  type RiderPayoutConfig,
  type SettlementReturnRow,
} from '@/lib/riderPayout';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import { getCurrentWeekRange, isMondayDate } from '@/lib/weekRange';
import { logger } from '@/lib/logger';
import type {
  OwnerSettlementRow,
  SettlementRequestSnapshot,
} from '@/lib/settlementLedger';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

interface SettlePayload {
  riderId: string;
  weekStart: string;
  weekEnd: string;
  notes?: string;
}

const inFlightSettlements = new Map<string, Promise<{ success: boolean; data?: unknown; error?: string }>>();

export async function settleWeeklyPayout(payload: SettlePayload) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  const { riderId, weekStart, weekEnd } = payload;

  if (!riderId || typeof riderId !== 'string' || riderId.length === 0) {
    return { success: false, error: 'Invalid rider ID' };
  }
  if (!weekStart || !weekEnd) {
    return { success: false, error: 'Week start and end dates are required' };
  }

  if (!isMondayDate(weekStart) || !DATE_RE.test(weekEnd)) {
    return { success: false, error: 'weekStart must be a Monday (YYYY-MM-DD) and weekEnd a valid date' };
  }

  const flightKey = `${riderId}:${weekStart}`;
  const existingFlight = inFlightSettlements.get(flightKey);
  if (existingFlight) {
    return existingFlight;
  }

  const execPromise = (async () => {
    try {
      return await executeSettlement(payload);
    } finally {
      inFlightSettlements.delete(flightKey);
    }
  })();

  inFlightSettlements.set(flightKey, execPromise);
  return execPromise;
}

export type {
  SettlementItem,
  SettlementPeriodCoverage,
  SettlementRequestSnapshot,
  OwnerSettlementRow,
} from '@/lib/settlementLedger';

function rpcErrorMessage(error: { message?: string } | null, fallback: string): string {
  return error?.message || fallback;
}

export async function getRiderSettlementOverview() {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  const { weekStart, weekEnd } = getCurrentWeekRange();
  const periodStart = new Date(`${weekStart}T00:00:00+05:30`).toISOString();
  const periodEnd = new Date(new Date(`${weekEnd}T00:00:00+05:30`).getTime() + 24 * 60 * 60 * 1000).toISOString();

  const { data, error } = await supabaseAdmin.rpc('list_rider_settlement_positions', {
    p_period_start: periodStart,
    p_period_end: periodEnd,
  });
  if (error) {
    logger.error('[SettlementActions] list_rider_settlement_positions failed', error);
    return { success: false, error: 'Could not load rider settlement positions' };
  }

  const rows = (data ?? []) as unknown as OwnerSettlementRow[];
  const pendingIds = rows.map((r) => r.pending_settlement_id).filter((id): id is string => Boolean(id));
  const pendingById = new Map<string, SettlementRequestSnapshot>();
  if (pendingIds.length > 0) {
    const snapshots = await Promise.all(
      pendingIds.map((id) => supabaseAdmin.rpc('get_rider_settlement_request_snapshot', { p_settlement_id: id })),
    );
    for (const snap of snapshots) {
      if (snap.error || !snap.data) {
        logger.error(
          '[SettlementActions] get_rider_settlement_request_snapshot failed',
          snap.error ?? { message: 'missing snapshot' },
        );
        return { success: false, error: 'Could not load pending settlement details' };
      }
      const snapshot = snap.data as unknown as SettlementRequestSnapshot;
      pendingById.set(snapshot.id, snapshot);
    }
  }
  const enriched = rows.map((row) => {
    const pending = row.pending_settlement_id ? pendingById.get(row.pending_settlement_id) ?? null : null;
    const debtReserved = pending ? Number(pending.debt_reserved ?? pending.debt_recovered ?? 0) : 0;
    const debtOutstanding = Number(row.debt_outstanding ?? 0);
    return {
      ...row,
      pending,
      debt_reserved: debtReserved,
      debt_adjustable: Math.max(0, Math.round((debtOutstanding - debtReserved) * 100) / 100),
    };
  });
  return { success: true, data: enriched };
}

export async function reserveRiderSettlement(payload: { riderId: string; notes?: string }) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };
  if (!payload?.riderId || !isValidUUID(payload.riderId)) {
    return { success: false, error: 'Invalid rider ID' };
  }

  const { data, error } = await supabaseAdmin.rpc('reserve_rider_settlement', {
    p_rider_id: payload.riderId,
    p_notes: payload.notes?.trim() || null,
  });
  if (error) {
    logger.error('[SettlementActions] reserve_rider_settlement failed', error);
    return { success: false, error: rpcErrorMessage(error, 'Failed to reserve settlement') };
  }
  return { success: true, data: data as unknown as SettlementRequestSnapshot };
}

export async function confirmRiderSettlement(payload: { settlementId: string; notes?: string }) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };
  if (!payload?.settlementId || !isValidUUID(payload.settlementId)) {
    return { success: false, error: 'Invalid settlement ID' };
  }

  const { data, error } = await supabaseAdmin.rpc('confirm_rider_settlement', {
    p_settlement_id: payload.settlementId,
    p_confirmed_by: 'owner',
    p_notes: payload.notes?.trim() || null,
  });
  if (error) {
    logger.error('[SettlementActions] confirm_rider_settlement failed', error);
    return { success: false, error: rpcErrorMessage(error, 'Failed to confirm settlement') };
  }
  return { success: true, data: data as unknown as SettlementRequestSnapshot };
}

export async function cancelRiderSettlement(payload: { settlementId: string }) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };
  if (!payload?.settlementId || !isValidUUID(payload.settlementId)) {
    return { success: false, error: 'Invalid settlement ID' };
  }

  const { data, error } = await supabaseAdmin.rpc('cancel_rider_settlement', {
    p_settlement_id: payload.settlementId,
  });
  if (error) {
    logger.error('[SettlementActions] cancel_rider_settlement failed', error);
    return { success: false, error: rpcErrorMessage(error, 'Failed to cancel settlement') };
  }
  return { success: true, data: data as unknown as SettlementRequestSnapshot };
}

export type { SettlementBreakdown, SettlementReturnRow } from '@/lib/riderPayout';

export async function computeSettlementEarnings(
  delivered: Array<{ rider_earning?: number | null; distance_km?: number | null }>,
  cancelledAfterPickup: Array<{ rider_earning?: number | null }> = [],
  returns: SettlementReturnRow[] = [],
  payoutConfig: RiderPayoutConfig = DEFAULT_RIDER_PAYOUT,
): Promise<number> {
  return computeSettlementBreakdown(delivered, cancelledAfterPickup, returns, payoutConfig).netTotal;
}

async function executeSettlement(payload: SettlePayload) {
  const { riderId, weekStart, weekEnd, notes } = payload;
  const weekStartIso = new Date(`${weekStart}T00:00:00+05:30`).toISOString();
  const weekEndIso = new Date(`${weekEnd}T23:59:59+05:30`).toISOString();

  // F5: reject overlapping windows. Same-key (week_start === payload.weekStart)
  // rows are allowed through — the RPC's advisory lock + delta converge them.
  const { data: overlapping, error: overlapError } = await supabaseAdmin
    .from('rider_settlements')
    .select('id')
    .eq('rider_id', riderId)
    .neq('week_start', weekStart)
    .lt('week_start', weekEnd)
    .gt('week_end', weekStart)
    .limit(1);

  if (overlapError) {
    logger.error('[SettlementActions] overlap check failed', overlapError);
    return { success: false, error: 'Failed to validate settlement window' };
  }
  if (overlapping && overlapping.length > 0) {
    return { success: false, error: 'Week overlaps an existing settlement for this rider' };
  }

  const { data: orders, error: ordersError } = await supabaseAdmin
    .from('orders')
    .select('id, rider_id, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay, distance_km, delivered_at, batch_id')
    .is('deleted_at', null)
    .eq('order_status', 'delivered')
    .eq('rider_id', riderId)
    .gte('delivered_at', weekStartIso)
    .lte('delivered_at', weekEndIso)
    .order('delivered_at', { ascending: true });

  if (ordersError) {
    logger.error('[SettlementActions] delivered orders read failed', ordersError);
    return { success: false, error: 'Failed to validate settlement inputs' };
  }

  const deliveredRows = orders ?? [];

  // Ensure the rider has no active orders in flight
  const { data: activeOrders, error: activeOrdersError } = await supabaseAdmin
    .from('orders')
    .select('id')
    .eq('rider_id', riderId)
    .not('order_status', 'in', '("delivered","cancelled")');

  if (activeOrdersError) {
    logger.error('[SettlementActions] active order check failed', activeOrdersError);
    return { success: false, error: 'Failed to validate settlement inputs' };
  }

  if (activeOrders && activeOrders.length > 0) {
    return { success: false, error: 'Cannot settle: Rider has active orders in flight.' };
  }

  // Settlement must never silently count a missing rider_earning as ₹0 —
  // that underpays the rider and destroys the evidence. Recompute from
  // distance_km when possible; otherwise refuse the whole settlement with
  // the offending order ids listed.
  interface SettlementOrder {
    id?: string;
    rider_earning?: number | null;
    rider_base_pay?: number | null;
    rider_return_pay?: number | null;
    rider_peak_pay?: number | null;
    distance_km?: number | null;
    delivered_at?: string | null;
    batch_id?: string | null;
  }
  const unreconcilable = (deliveredRows as SettlementOrder[]).filter(
    (o) => (o.rider_earning == null) && (o.distance_km == null),
  );
  if (unreconcilable.length > 0) {
    const ids = unreconcilable.map((o) => o.id ?? '(no id)').join(', ');
    logger.error(
      '[SettlementActions] delivered orders with no rider_earning and no distance_km — refusing settlement',
      { ids },
    );
    return {
      success: false,
      error: `Settlement blocked: delivered order(s) [${ids}] have no rider_earning and no distance to recompute from. Fix these orders before settling — paying them silently as ₹0 would underpay the rider.`,
    };
  }

  // Part C: a cancelled-after-assignment order and any completed return legs
  // also pay the rider for this week.
  const { data: cancelledRows, error: cancelledError } = await supabaseAdmin
    .from('orders')
    .select('id, rider_earning')
    .is('deleted_at', null)
    .eq('order_status', 'cancelled')
    .eq('rider_id', riderId)
    .not('cancellation_stage', 'is', null)
    .gte('updated_at', weekStartIso)
    .lte('updated_at', weekEndIso);

  const { data: returnRows, error: returnsError } = await supabaseAdmin
    .from('order_returns')
    .select('id, status, return_leg_earning, penalty_amount')
    .eq('rider_id', riderId)
    .in('status', ['returned', 'force_closed'])
    .gte('confirmed_at', weekStartIso)
    .lte('confirmed_at', weekEndIso);

  // Penalties are not week-scoped: every penalty not yet applied is deducted
  // in the rider's next settlement, however old it is.
  const { data: unappliedPenaltyRows, error: penaltiesError } = await supabaseAdmin
    .from('order_returns')
    .select('id, penalty_amount')
    .eq('rider_id', riderId)
    .gt('penalty_amount', 0)
    .is('penalty_applied_at', null);

  if (cancelledError) {
    logger.error('[SettlementActions] cancelled earnings read failed', cancelledError);
    return { success: false, error: 'Failed to validate settlement inputs' };
  }
  if (returnsError) {
    logger.error('[SettlementActions] return earnings read failed', returnsError);
    return { success: false, error: 'Failed to validate settlement inputs' };
  }
  if (penaltiesError) {
    logger.error('[SettlementActions] unapplied penalties read failed', penaltiesError);
    return { success: false, error: 'Failed to validate settlement inputs' };
  }

  const cancelled = cancelledRows ?? [];
  const returns = returnRows ?? [];
  const unappliedPenalties = unappliedPenaltyRows ?? [];

  if (!hasSettlementActivity(deliveredRows, cancelled, returns, unappliedPenalties)) {
    return {
      success: false,
      error: 'No payable activity found for this rider in the specified week',
    };
  }

  const payoutConfig = await getRiderPayoutConfig();
  const breakdown = computeSettlementBreakdown(deliveredRows, cancelled, returns, payoutConfig);
  // Gross weekly earnings; penalties and carried debt are applied atomically
  // inside settle_rider_week_with_penalties so the paid amount can never go
  // negative and each penalty is marked applied exactly once.
  const totalEarnings =
    breakdown.deliveredEarnings + breakdown.cancelledLegEarnings + breakdown.returnLegEarnings;
  const totalBonus = 0;
  const totalDeliveries = deliveredRows.length;

  // Fetch existing notes only — the ledger delta is computed atomically
  // inside settle_rider_week_with_penalties, so this read cannot race the balance.
  const { data: existingSettlement, error: notesError } = await supabaseAdmin
    .from('rider_settlements')
    .select('notes')
    .eq('rider_id', riderId)
    .eq('week_start', weekStart)
    .maybeSingle();

  if (notesError) {
    logger.error('[SettlementActions] existing settlement notes read failed', notesError);
    return { success: false, error: 'Failed to validate settlement inputs' };
  }

  // HUNT-008: one atomic authority — the settlement-row upsert, the penalty
  // markers, the debt and the ledger delta happen in a single RPC call
  // (advisory xact lock on rider+week, previous totals read FOR UPDATE, delta
  // applied in the same transaction). No second roundtrip, so concurrent
  // settles cannot double-credit riders.total_settled or double-apply a penalty.
  const { error: rpcError } = await supabaseAdmin.rpc('settle_rider_week_with_penalties', {
    p_rider_id: riderId,
    p_week_start: weekStart,
    p_week_end: weekEnd,
    p_total_deliveries: totalDeliveries,
    p_total_earnings: totalEarnings,
    p_total_bonus: totalBonus,
    p_notes: notes || existingSettlement?.notes || null,
    p_delivered_base_pay: breakdown.deliveredBasePay,
    p_delivered_return_pay: breakdown.deliveredReturnPay,
    p_delivered_peak_pay: breakdown.deliveredPeakPay,
  });

  if (rpcError) {
    // BUG-044: never fall back to a read-modify-write of riders.total_settled
    // — concurrent settlements would lose or double-count the delta. Surface
    // the failure so the admin can retry.
    logger.error('[SettlementActions] settle_rider_week_with_penalties failed — settlement balance not updated', rpcError);
    return { success: false, error: 'Failed to update rider settlement balance' };
  }

  const { data, error } = await supabaseAdmin
    .from('rider_settlements')
    .select()
    .eq('rider_id', riderId)
    .eq('week_start', weekStart)
    .single();

  if (error) {
    return { success: false, error: error.message };
  }

  return { success: true, data };
}

interface SettlementHistoryRow {
  id: string;
  rider_id: string;
  week_start: string;
  total_earnings: number;
  total_amount: number;
  delivered_base_pay?: number | null;
  delivered_return_pay?: number | null;
  delivered_peak_pay?: number | null;
  [key: string]: unknown;
}

interface SettlementHistoryEntry extends SettlementHistoryRow {
  /** Cash actually handed to the rider — never negative (ADR-0002 D2). */
  cash_paid: number;
  /** Penalties applied to this settlement, read from their applied markers. */
  penalties_applied: number;
  /** Shortfall this settlement could not absorb, carried into later weeks. */
  debt_carried: number;
  delivered_base_pay: number | null;
  delivered_return_pay: number | null;
  delivered_peak_pay: number | null;
  /** IST Monday–Sunday periods covered by the earning allocations. */
  periods?: Array<{ week_start: string; week_end: string; amount: number }>;
}

function istDateKey(value: string): string {
  return new Date(new Date(value).getTime() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

function istWeekStart(dateKey: string): string {
  const date = new Date(`${dateKey}T00:00:00Z`);
  const offset = (date.getUTCDay() + 6) % 7;
  date.setUTCDate(date.getUTCDate() - offset);
  return date.toISOString().slice(0, 10);
}

function addIsoDays(dateKey: string, days: number): string {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const SETTLEMENT_HISTORY_PAGE_SIZE = 200;
const SETTLEMENT_HISTORY_ID_CHUNK_SIZE = 100;

type SettlementQueryResult = { data: unknown; error: { message: string } | null };

async function fetchPagedSettlementRows<T>(
  fetchPage: (from: number, to: number) => PromiseLike<SettlementQueryResult>,
): Promise<{ data: T[]; error: { message: string } | null }> {
  const rows: T[] = [];
  for (let from = 0; ; from += SETTLEMENT_HISTORY_PAGE_SIZE) {
    const { data, error } = await fetchPage(from, from + SETTLEMENT_HISTORY_PAGE_SIZE - 1);
    if (error) return { data: [], error };
    const page = (data ?? []) as T[];
    rows.push(...page);
    if (page.length < SETTLEMENT_HISTORY_PAGE_SIZE) break;
  }
  return { data: rows, error: null };
}

function chunkSettlementIds(ids: string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < ids.length; index += SETTLEMENT_HISTORY_ID_CHUNK_SIZE) {
    chunks.push(ids.slice(index, index + SETTLEMENT_HISTORY_ID_CHUNK_SIZE));
  }
  return chunks;
}

interface SettlementRequestHistoryRow {
  id: string;
  rider_id: string;
  origin: string;
  legacy_settlement_id: string | null;
  earnings_total: number;
  penalties_total: number;
  debt_in: number;
  debt_recovered: number;
  debt_out: number;
  cash_amount: number;
  notes: string | null;
  confirmed_at: string | null;
  riders?: { name: string | null; phone: string | null } | Array<{ name: string | null; phone: string | null }> | null;
}

interface LegacySettlementDetail {
  id: string;
  week_start: string;
  week_end: string;
  total_deliveries: number;
  delivered_base_pay: number | null;
  delivered_return_pay: number | null;
  delivered_peak_pay: number | null;
}

interface AppliedPenaltyHistoryRow {
  id: string;
  penalty_applied_settlement_id: string | null;
  penalty_amount: number | string | null;
}

interface EarningAllocationHistoryRow {
  id: string;
  settlement_id: string;
  amount: number | string | null;
  rider_earnings:
    | { earned_at?: string | null; source_kind?: string | null; base_pay?: number | string | null; return_pay?: number | string | null; peak_pay?: number | string | null }
    | Array<{ earned_at?: string | null; source_kind?: string | null; base_pay?: number | string | null; return_pay?: number | string | null; peak_pay?: number | string | null }>
    | null;
}

export async function getSettlementHistory(riderId?: string) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  const legacyResult = await fetchPagedSettlementRows<SettlementHistoryRow>((from, to) => {
    let query = supabaseAdmin
      .from('rider_settlements')
      .select('*, riders(name, phone)')
      .order('week_start', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to);
    if (riderId) query = query.eq('rider_id', riderId);
    return query;
  });
  if (legacyResult.error) return { success: false, error: legacyResult.error.message };

  const rows = legacyResult.data;
  const settlementIds = Array.from(new Set(rows.map((row) => row.id)));

  const penaltiesBySettlement = new Map<string, number>();
  for (const idsChunk of chunkSettlementIds(settlementIds)) {
    const penaltiesResult = await fetchPagedSettlementRows<AppliedPenaltyHistoryRow>((from, to) =>
      supabaseAdmin
        .from('order_returns')
        .select('id, penalty_applied_settlement_id, penalty_amount')
        .in('penalty_applied_settlement_id', idsChunk)
        .order('id', { ascending: true })
        .range(from, to),
    );
    if (penaltiesResult.error) return { success: false, error: penaltiesResult.error.message };

    for (const penalty of penaltiesResult.data) {
      const settlementId = penalty.penalty_applied_settlement_id;
      if (!settlementId) continue;
      penaltiesBySettlement.set(
        settlementId,
        (penaltiesBySettlement.get(settlementId) ?? 0) + Number(penalty.penalty_amount ?? 0),
      );
    }
  }

  const debtCarriedBySettlement = new Map<string, number>();
  const byRider = new Map<string, SettlementHistoryRow[]>();
  for (const row of rows) {
    const list = byRider.get(row.rider_id) ?? [];
    list.push(row);
    byRider.set(row.rider_id, list);
  }
  for (const list of byRider.values()) {
    list.sort((a, b) => a.week_start.localeCompare(b.week_start));
    let debtIn = 0;
    for (const row of list) {
      const earnings = Number(row.total_earnings ?? 0);
      const penalties = penaltiesBySettlement.get(row.id) ?? 0;
      const debtOut = Math.max(0, penalties + debtIn - earnings);
      debtCarriedBySettlement.set(row.id, debtOut);
      debtIn = debtOut;
    }
  }

  // Confirmed settlements from the ledger are merged with preserved legacy
  // weekly rows. A legacy row mirrored by a cutover settlement is shown once
  // through the ledger entry.
  const requestResult = await fetchPagedSettlementRows<SettlementRequestHistoryRow>((from, to) => {
    let query = supabaseAdmin
      .from('rider_settlement_requests')
      .select('*, riders(name, phone)')
      .eq('status', 'confirmed')
      .order('confirmed_at', { ascending: false })
      .order('id', { ascending: false })
      .range(from, to);
    if (riderId) query = query.eq('rider_id', riderId);
    return query;
  });
  if (requestResult.error) return { success: false, error: requestResult.error.message };

  const requestRows = requestResult.data;
  const mirroredLegacyIds = new Set(
    requestRows.map((r) => r.legacy_settlement_id).filter((id): id is string => Boolean(id)),
  );

  const legacyIds = Array.from(new Set(
    requestRows
      .map((r) => r.legacy_settlement_id)
      .filter((id): id is string => Boolean(id)),
  ));
  const legacyRowsById = new Map<string, LegacySettlementDetail>();
  for (const idsChunk of chunkSettlementIds(legacyIds)) {
    const legacyRowsResult = await fetchPagedSettlementRows<LegacySettlementDetail>((from, to) =>
      supabaseAdmin
        .from('rider_settlements')
        .select('id, week_start, week_end, total_deliveries, delivered_base_pay, delivered_return_pay, delivered_peak_pay')
        .in('id', idsChunk)
        .order('id', { ascending: true })
        .range(from, to),
    );
    if (legacyRowsResult.error) return { success: false, error: legacyRowsResult.error.message };
    for (const legacy of legacyRowsResult.data) {
      legacyRowsById.set(legacy.id, legacy);
    }
  }

  const requestedIds = Array.from(new Set(requestRows.map((r) => r.id)));
  const statsByRequest = new Map<
    string,
    {
      periods: Map<string, number>;
      deliveries: number;
      basePay: number;
      returnPay: number;
      peakPay: number;
      baseUnknown: boolean;
      returnUnknown: boolean;
      peakUnknown: boolean;
    }
  >();
  for (const idsChunk of chunkSettlementIds(requestedIds)) {
    const allocsResult = await fetchPagedSettlementRows<EarningAllocationHistoryRow>((from, to) =>
      supabaseAdmin
        .from('rider_settlement_allocations')
        .select('id, settlement_id, amount, rider_earnings(earned_at, source_kind, base_pay, return_pay, peak_pay)')
        .in('settlement_id', idsChunk)
        .eq('kind', 'earning')
        .order('id', { ascending: true })
        .range(from, to),
    );
    if (allocsResult.error) return { success: false, error: allocsResult.error.message };

    for (const alloc of allocsResult.data) {
      const joined = Array.isArray(alloc.rider_earnings) ? alloc.rider_earnings[0] : alloc.rider_earnings;
      let stats = statsByRequest.get(alloc.settlement_id);
      if (!stats) {
        stats = {
          periods: new Map(),
          deliveries: 0,
          basePay: 0,
          returnPay: 0,
          peakPay: 0,
          baseUnknown: false,
          returnUnknown: false,
          peakUnknown: false,
        };
        statsByRequest.set(alloc.settlement_id, stats);
      }
      if (joined?.source_kind === 'delivery') {
        stats.deliveries += 1;
        if (joined.base_pay == null) stats.baseUnknown = true;
        else stats.basePay += Number(joined.base_pay);
        if (joined.return_pay == null) stats.returnUnknown = true;
        else stats.returnPay += Number(joined.return_pay);
        if (joined.peak_pay == null) stats.peakUnknown = true;
        else stats.peakPay += Number(joined.peak_pay);
      }
      const earnedAt = joined?.earned_at;
      if (!earnedAt) continue;
      const weekStart = istWeekStart(istDateKey(earnedAt));
      stats.periods.set(
        weekStart,
        (stats.periods.get(weekStart) ?? 0) + Number(alloc.amount ?? 0),
      );
    }
  }

  const legacyEntries: SettlementHistoryEntry[] = rows
    .filter((row) => !mirroredLegacyIds.has(row.id))
    .map((row) => ({
      ...row,
      cash_paid: Number(row.total_amount ?? 0),
      penalties_applied: penaltiesBySettlement.get(row.id) ?? 0,
      debt_carried: debtCarriedBySettlement.get(row.id) ?? 0,
      delivered_base_pay: row.delivered_base_pay == null ? null : Number(row.delivered_base_pay),
      delivered_return_pay: row.delivered_return_pay == null ? null : Number(row.delivered_return_pay),
      delivered_peak_pay: row.delivered_peak_pay == null ? null : Number(row.delivered_peak_pay),
    }));

  const ledgerEntries = requestRows.map((req) => {
    const rider = Array.isArray(req.riders) ? req.riders[0] : req.riders;
    const stats = statsByRequest.get(req.id);
    const periods = Array.from(stats?.periods.entries() ?? [])
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([weekStart, amount]) => ({
        week_start: weekStart,
        week_end: addIsoDays(weekStart, 6),
        amount,
      }));
    const legacy = req.legacy_settlement_id ? legacyRowsById.get(req.legacy_settlement_id) : undefined;
    const confirmedDate = req.confirmed_at ? istDateKey(req.confirmed_at) : '';
    const fallbackStart = periods[0]?.week_start ?? confirmedDate;
    const fallbackEnd = periods[periods.length - 1]?.week_end ?? confirmedDate;
    const legacyPeriods = legacy
      ? [{
          week_start: legacy.week_start,
          week_end: legacy.week_end,
          amount: Number(req.earnings_total ?? 0),
        }]
      : periods;
    const deliveredBasePay = stats?.baseUnknown
      ? null
      : legacy?.delivered_base_pay != null
        ? Number(legacy.delivered_base_pay)
        : (stats?.basePay ?? 0);
    const deliveredReturnPay = stats?.returnUnknown
      ? null
      : legacy?.delivered_return_pay != null
        ? Number(legacy.delivered_return_pay)
        : (stats?.returnPay ?? 0);
    const deliveredPeakPay = stats?.peakUnknown
      ? null
      : legacy?.delivered_peak_pay != null
        ? Number(legacy.delivered_peak_pay)
        : (stats?.peakPay ?? 0);
    return {
      id: req.id,
      rider_id: req.rider_id,
      week_start: legacy?.week_start ?? fallbackStart,
      week_end: legacy?.week_end ?? fallbackEnd,
      total_deliveries: Number(legacy?.total_deliveries ?? stats?.deliveries ?? 0),
      total_earnings: Number(req.earnings_total ?? 0),
      total_amount: Number(req.cash_amount ?? 0),
      delivered_base_pay: deliveredBasePay,
      delivered_return_pay: deliveredReturnPay,
      delivered_peak_pay: deliveredPeakPay,
      settled_at: req.confirmed_at,
      notes: req.notes,
      origin: req.origin,
      riders: rider ? { name: rider.name, phone: rider.phone } : null,
      cash_paid: Number(req.cash_amount ?? 0),
      penalties_applied: Number(req.penalties_total ?? 0),
      debt_carried: Number(req.debt_out ?? 0),
      periods: legacyPeriods,
    } as unknown as SettlementHistoryEntry;
  });

  const entries = [...legacyEntries, ...ledgerEntries].sort((a, b) => {
    const byDate = String(b.settled_at ?? '').localeCompare(String(a.settled_at ?? ''));
    return byDate !== 0 ? byDate : String(b.id).localeCompare(String(a.id));
  });

  return { success: true, data: entries };
}

export async function getAdminSettlementStatus(riderIds: string[], weekStart: string) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  const { data, error } = await supabaseAdmin
    .from('rider_settlements')
    .select('rider_id, week_start')
    .in('rider_id', riderIds)
    .eq('week_start', weekStart);

  if (error) return { success: false, error: error.message };
  return { success: true, data };
}

export async function getRiderWeekSettlementStatus(riderId: string, weekStart: string) {
  const auth = await verifyRiderSession();
  if (!auth.success) return { success: false, error: auth.error };

  if (auth.session?.id !== riderId) {
    return { success: false, error: 'Forbidden' };
  }

  const { data, error } = await supabaseAdmin
    .from('rider_settlements')
    .select('id, settled_at, total_amount, notes')
    .eq('rider_id', riderId)
    .eq('week_start', weekStart)
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  return { success: true, data };
}

export interface RiderSettlementHistoryRow {
  week_start: string;
  week_end: string;
  total_amount: number;
  total_deliveries: number;
  settled_at: string | null;
  notes: string | null;
}

export async function getRiderSettlementHistory(
  sessionToken: string,
  riderId: string,
  limit = 8,
): Promise<{ success: boolean; data?: RiderSettlementHistoryRow[]; error?: string }> {
  if (!sessionToken || !isValidUUID(riderId)) {
    return { success: false, error: 'Invalid rider session' };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success || session.session?.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match' };
  }

  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 8, 1), 50);
  const { data, error } = await supabaseAdmin
    .from('rider_settlements')
    .select('week_start, week_end, total_amount, total_deliveries, settled_at, notes')
    .eq('rider_id', riderId)
    .order('week_start', { ascending: false })
    .limit(safeLimit);

  if (error) return { success: false, error: error.message };
  return { success: true, data: (data ?? []) as RiderSettlementHistoryRow[] };
}

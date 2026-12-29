import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { computeSettlementBreakdown, type RiderPayoutConfig } from '@/lib/riderPayout';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import { logger } from '@/lib/logger';
import { withTimeout } from '@/lib/withTimeout';
import { getCurrentWeekRange } from '@/lib/weekRange';

export const RIDER_DB_TIMEOUT_MS = 6_000;

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

export function istDateKey(iso: string): string {
  return new Date(new Date(iso).getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
}

/**
 * Part C: a pending return leg plus the order identity the rider needs to
 * identify the handback at the restaurant. Every order field is nullable so
 * the card can fall back safely.
 */
export interface RiderPendingReturn {
  returnId: string;
  orderId: string;
  createdAt: string | null;
  friendlyId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  cancelReason: string | null;
  customerHelpMessage: string | null;
  totalAmount: number | null;
}

interface PendingReturnOrderJoin {
  friendly_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  cancel_reason: string | null;
  customer_help_message: string | null;
  total_amount: number | string | null;
}

interface PendingReturnRow {
  id: string;
  order_id: string;
  created_at: string | null;
  orders: PendingReturnOrderJoin | PendingReturnOrderJoin[] | null;
}

function pendingReturnIdentity(
  joined: PendingReturnRow['orders'],
): Omit<RiderPendingReturn, 'returnId' | 'orderId' | 'createdAt'> {
  const order = Array.isArray(joined) ? joined[0] : joined;
  const amount = order?.total_amount == null ? null : Number(order.total_amount);
  return {
    friendlyId: order?.friendly_id ?? null,
    customerName: order?.customer_name ?? null,
    customerPhone: order?.customer_phone ?? null,
    cancelReason: order?.cancel_reason ?? null,
    customerHelpMessage: order?.customer_help_message ?? null,
    totalAmount: amount != null && Number.isFinite(amount) ? amount : null,
  };
}

/** Post-auth read of pending returns (shared by Server Actions and HTTP routes). */
export async function fetchPendingReturns(riderId: string): Promise<RiderPendingReturn[]> {
  const { data, error } = await supabaseAdmin
    .from('order_returns')
    .select(
      'id, order_id, created_at, orders(friendly_id, customer_name, customer_phone, cancel_reason, customer_help_message, total_amount)',
    )
    .eq('rider_id', riderId)
    .eq('status', 'pending');
  if (error) {
    logger.error('Failed to fetch rider pending returns:', error);
    throw new Error(`rider pending returns read failed: ${error.message}`);
  }
  if (!data) return [];
  return (data as unknown as PendingReturnRow[]).map((r) => ({
    returnId: r.id,
    orderId: r.order_id,
    createdAt: r.created_at,
    ...pendingReturnIdentity(r.orders),
  }));
}

export interface RiderDashboardStats {
  totalDeliveries: number;
  totalEarnings: number;
  todayDeliveries: number;
  todayEarnings: number;
  todayDistanceKm: number;
  weekDeliveries: number;
  weekEarnings: number;
  outstandingPenaltyDebt: number;
}

/** Post-auth stats computation (shared by getRiderStats, getRiderDashboardData, and GET /api/rider/dashboard). */
export async function computeRiderStats(riderId: string): Promise<RiderDashboardStats> {
  const { data: rider, error: riderError } = await supabaseAdmin
    .from('riders')
    .select('total_deliveries, total_earnings, outstanding_penalty_debt')
    .eq('id', riderId)
    .single();

  if (riderError) {
    throw new Error(`rider stats: riders read failed: ${riderError.message}`);
  }

  // IST midnight and Monday 00:00 IST boundaries (matching getRiderEarningHistory).
  const now = new Date();
  const todayKey = istDateKey(now.toISOString());
  const todayStartMs = new Date(`${todayKey}T00:00:00+05:30`).getTime();

  const { weekStart } = getCurrentWeekRange(now);
  const weekStartIso = new Date(`${weekStart}T00:00:00+05:30`).toISOString();
  const weekStartMs = new Date(weekStartIso).getTime();
  const nextWeekStartMs = weekStartMs + 7 * 24 * 60 * 60 * 1000;
  const nextWeekStartIso = new Date(nextWeekStartMs).toISOString();

  const [deliveredRes, cancelledRes, returnsRes] = await Promise.all([
    supabaseAdmin
      .from('orders')
      .select('rider_earning, distance_km, delivered_at')
      .is('deleted_at', null)
      .eq('rider_id', riderId)
      .eq('order_status', 'delivered')
      .lt('delivered_at', nextWeekStartIso)
      .gte('delivered_at', weekStartIso),
    supabaseAdmin
      .from('orders')
      .select('rider_earning, updated_at')
      .is('deleted_at', null)
      .eq('rider_id', riderId)
      .eq('order_status', 'cancelled')
      .not('cancellation_stage', 'is', null)
      .lt('updated_at', nextWeekStartIso)
      .gte('updated_at', weekStartIso),
    supabaseAdmin
      .from('order_returns')
      .select('status, return_leg_earning, confirmed_at')
      .eq('rider_id', riderId)
      .eq('status', 'returned')
      .lt('confirmed_at', nextWeekStartIso)
      .gte('confirmed_at', weekStartIso),
  ]);

  if (deliveredRes.error) {
    throw new Error(`rider stats: week delivered orders read failed: ${deliveredRes.error.message}`);
  }
  if (cancelledRes.error) {
    throw new Error(`rider stats: week cancelled orders read failed: ${cancelledRes.error.message}`);
  }
  if (returnsRes.error) {
    throw new Error(`rider stats: week returns read failed: ${returnsRes.error.message}`);
  }

  const inWeek = (iso: string | null | undefined): boolean => {
    if (!iso) return false;
    const ms = Date.parse(iso);
    return !Number.isNaN(ms) && ms >= weekStartMs && ms < nextWeekStartMs;
  };
  const isToday = (iso: string | null | undefined): boolean => {
    if (!iso) return false;
    const ms = Date.parse(iso);
    return !Number.isNaN(ms) && ms >= todayStartMs && ms < nextWeekStartMs && istDateKey(iso) === todayKey;
  };

  type StatsDeliveredRow = {
    rider_earning: number | null;
    distance_km: number | null;
    delivered_at: string | null;
  };
  type StatsCancelledRow = {
    rider_earning: number | null;
    updated_at: string | null;
  };
  type StatsReturnRow = {
    status: string | null;
    return_leg_earning: number | null;
    confirmed_at: string | null;
  };

  const weekDelivered = (deliveredRes.data ?? []) as StatsDeliveredRow[];
  const weekCancelled = ((cancelledRes.data ?? []) as StatsCancelledRow[]).filter(
    (o) => Number(o.rider_earning ?? 0) > 0 && inWeek(o.updated_at),
  );
  const weekReturns = ((returnsRes.data ?? []) as StatsReturnRow[]).filter(
    (r) => r.status === 'returned' && inWeek(r.confirmed_at),
  );

  const todayDelivered = weekDelivered.filter((o) => isToday(o.delivered_at));
  const todayCancelled = weekCancelled.filter((o) => isToday(o.updated_at));
  const todayReturns = weekReturns.filter((r) => isToday(r.confirmed_at));

  const needsPayoutFallback = weekDelivered.some(
    (o) => o.rider_earning == null && o.distance_km != null,
  );
  const payoutConfig = needsPayoutFallback ? await getRiderPayoutConfig() : undefined;

  const weekBreakdown = computeSettlementBreakdown(
    weekDelivered,
    weekCancelled,
    weekReturns,
    payoutConfig,
  );
  const todayBreakdown = computeSettlementBreakdown(
    todayDelivered,
    todayCancelled,
    todayReturns,
    payoutConfig,
  );

  const todayDistance = todayDelivered.reduce((sum, o) => sum + (o.distance_km || 0), 0);

  return {
    totalDeliveries: rider?.total_deliveries || 0,
    totalEarnings: rider?.total_earnings || 0,
    todayDeliveries: todayDelivered.length,
    todayEarnings:
      todayBreakdown.deliveredEarnings +
      todayBreakdown.cancelledLegEarnings +
      todayBreakdown.returnLegEarnings,
    todayDistanceKm: Math.round(todayDistance * 10) / 10,
    weekDeliveries: weekDelivered.length,
    weekEarnings:
      weekBreakdown.deliveredEarnings +
      weekBreakdown.cancelledLegEarnings +
      weekBreakdown.returnLegEarnings,
    outstandingPenaltyDebt: Number(rider?.outstanding_penalty_debt ?? 0),
  };
}

export const RIDER_ACTIVE_ORDER_COLUMNS =
  'id, friendly_id, order_status, customer_name, delivery_address, distance_km, rider_earning, lat, lng, manual_dispatch, batch_id, batch_index, rider_accepted_at, rider_id, delivery_code_required, pickup_otp_verified_at, rider_started_at, pickup_issue_at';

const RIDER_ACTIVE_ORDER_KEYS = [
  'id',
  'friendly_id',
  'order_status',
  'customer_name',
  'delivery_address',
  'distance_km',
  'rider_earning',
  'lat',
  'lng',
  'manual_dispatch',
  'batch_id',
  'batch_index',
  'rider_accepted_at',
  'rider_id',
  'delivery_code_required',
  'pickup_otp_verified_at',
  'rider_started_at',
  'pickup_issue_at',
] as const;

export function sanitizeRiderActiveOrder(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of RIDER_ACTIVE_ORDER_KEYS) {
    if (key in row && row[key] !== undefined) {
      out[key] = row[key];
    }
  }
  return out;
}

export async function fetchActiveOrders(riderId: string): Promise<Record<string, unknown>[]> {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select(RIDER_ACTIVE_ORDER_COLUMNS)
    .eq('rider_id', riderId)
    .not('order_status', 'in', '("delivered","cancelled")')
    .order('rider_accepted_at', { ascending: true })
    .limit(2);

  if (error) {
    logger.error('Failed to fetch rider active orders:', error);
    throw new Error(`rider active orders read failed: ${error.message}`);
  }
  return ((data || []) as unknown as Record<string, unknown>[]).map(sanitizeRiderActiveOrder);
}

interface UnappliedPenaltyRow {
  id: string;
  penalty_amount: number | null;
}

export interface UnappliedPenaltyReadResult {
  rows: UnappliedPenaltyRow[];
  error: { message: string } | null;
}

/**
 * Every penalty the next settlement will apply. Mirrors the settlement RPC:
 * rider-wide (not week-scoped) and only rows without an applied marker.
 */
export async function fetchUnappliedPenalties(riderId: string): Promise<UnappliedPenaltyReadResult> {
  const { data, error } = await supabaseAdmin
    .from('order_returns')
    .select('id, penalty_amount')
    .eq('rider_id', riderId)
    .gt('penalty_amount', 0)
    .is('penalty_applied_at', null);

  if (error) return { rows: [], error };
  return { rows: (data ?? []) as unknown as UnappliedPenaltyRow[], error: null };
}

export interface RiderDashboardData {
  success: boolean;
  stats?: RiderDashboardStats;
  activeOrders?: Record<string, unknown>[];
  pendingReturns?: RiderPendingReturn[];
  penaltyNotice?: { count: number; total: number } | null;
  payoutConfig?: RiderPayoutConfig;
  authExpired?: boolean;
  error?: string;
}

/**
 * Post-auth dashboard read shared between `getRiderDashboardData` (Server Action)
 * and `GET /api/rider/dashboard` (abortable HTTP route). Every section read is
 * time-bounded and settled independently so one slow query omits only its field
 * instead of blanking live order cards.
 */
export async function readRiderDashboardData(riderId: string): Promise<RiderDashboardData> {
  const [
    statsResult,
    activeOrdersResult,
    pendingReturnsResult,
    penaltiesResult,
    payoutConfigResult,
  ] = await Promise.allSettled([
    withTimeout(computeRiderStats(riderId), RIDER_DB_TIMEOUT_MS, 'rider stats'),
    withTimeout(fetchActiveOrders(riderId), RIDER_DB_TIMEOUT_MS, 'rider active orders'),
    withTimeout(fetchPendingReturns(riderId), RIDER_DB_TIMEOUT_MS, 'rider pending returns'),
    withTimeout(fetchUnappliedPenalties(riderId), RIDER_DB_TIMEOUT_MS, 'rider unapplied penalties'),
    withTimeout(getRiderPayoutConfig(), RIDER_DB_TIMEOUT_MS, 'rider payout config'),
  ]);

  if (penaltiesResult.status === 'rejected') {
    logger.error('[RiderDashboard] dashboard penalties timed out', penaltiesResult.reason);
  } else if (penaltiesResult.value.error) {
    logger.error('[RiderDashboard] dashboard penalties query failed', penaltiesResult.value.error);
  }
  if (payoutConfigResult.status === 'rejected') {
    logger.warn('[RiderDashboard] dashboard payout config timed out', payoutConfigResult.reason);
  }

  const penaltiesOk = penaltiesResult.status === 'fulfilled' && !penaltiesResult.value.error;
  const unappliedPenalties = penaltiesOk ? penaltiesResult.value.rows : [];
  const unappliedTotal = unappliedPenalties.reduce(
    (sum, r) => sum + Number(r.penalty_amount ?? 0),
    0,
  );
  const stats = statsResult.status === 'fulfilled' ? statsResult.value : undefined;
  // The debt and the unapplied penalties are exactly what the next settlement
  // deducts (see settle_rider_week_with_penalties), so the banner shows their
  // sum instead of this week's penalty rows.
  const outstandingDebt = stats?.outstandingPenaltyDebt ?? 0;
  const pendingTotal = outstandingDebt + unappliedTotal;

  return {
    success: true,
    authExpired: false,
    stats,
    activeOrders:
      activeOrdersResult.status === 'fulfilled' ? activeOrdersResult.value : undefined,
    pendingReturns:
      pendingReturnsResult.status === 'fulfilled' ? pendingReturnsResult.value : undefined,
    penaltyNotice:
      stats && penaltiesOk
        ? pendingTotal > 0
          ? { count: unappliedPenalties.length, total: pendingTotal }
          : null
        : undefined,
    ...(payoutConfigResult.status === 'fulfilled'
      ? { payoutConfig: payoutConfigResult.value }
      : {}),
  };
}

import type { RiderPayoutConfig } from '@/lib/riderPayout';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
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
  cancelledBy?: string | null;
}

interface PendingReturnOrderJoin {
  friendly_id: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  cancel_reason: string | null;
  customer_help_message: string | null;
  total_amount: number | string | null;
  cancelled_by?: string | null;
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
    ...(order?.cancelled_by === 'customer_unreachable'
      ? { cancelledBy: 'customer_unreachable' }
      : {}),
  };
}

/** Post-auth read of pending returns (shared by Server Actions and HTTP routes). */
export async function fetchPendingReturns(riderId: string): Promise<RiderPendingReturn[]> {
  const { data, error } = await supabaseAdmin
    .from('order_returns')
    .select(
      'id, order_id, created_at, orders(friendly_id, customer_name, customer_phone, cancel_reason, customer_help_message, total_amount, cancelled_by)',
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

  const [deliveredRes, activityRes] = await Promise.all([
    supabaseAdmin
      .from('orders')
      .select('rider_earning, distance_km, delivered_at')
      .is('deleted_at', null)
      .eq('rider_id', riderId)
      .eq('order_status', 'delivered')
      .lt('delivered_at', nextWeekStartIso)
      .gte('delivered_at', weekStartIso),
    supabaseAdmin.rpc('get_rider_earning_activity_summary', {
      p_rider_id: riderId,
      p_start: weekStart,
      p_end: todayKey,
    }),
  ]);

  if (deliveredRes.error) {
    throw new Error(`rider stats: week delivered orders read failed: ${deliveredRes.error.message}`);
  }
  if (activityRes.error) {
    throw new Error(`rider stats: earning activity summary failed: ${activityRes.error.message}`);
  }

  type StatsDeliveredRow = {
    rider_earning: number | null;
    distance_km: number | null;
    delivered_at: string | null;
  };

  const weekDelivered = (deliveredRes.data ?? []) as StatsDeliveredRow[];
  const isToday = (iso: string | null | undefined): boolean => {
    if (!iso) return false;
    const ms = Date.parse(iso);
    return !Number.isNaN(ms) && ms >= todayStartMs && ms < nextWeekStartMs && istDateKey(iso) === todayKey;
  };
  const todayDelivered = weekDelivered.filter((o) => isToday(o.delivered_at));

  const todayDistance = todayDelivered.reduce((sum, o) => sum + (o.distance_km || 0), 0);

  const activityDays = (
    (activityRes.data ?? { days: [] }) as unknown as {
      days: Array<{
        date: string;
        deliveredEarnings: number;
        cancelledEarnings: number;
        otherEarnings: number;
      }>;
    }
  ).days ?? [];
  const grossOf = (day: { deliveredEarnings: number; cancelledEarnings: number; otherEarnings: number }) =>
    Number(day.deliveredEarnings ?? 0) + Number(day.cancelledEarnings ?? 0) + Number(day.otherEarnings ?? 0);
  const weekEarnings = activityDays.reduce((sum, day) => sum + grossOf(day), 0);
  const todayDay = activityDays.find((day) => day.date === todayKey);
  const todayEarnings = todayDay ? grossOf(todayDay) : 0;

  return {
    totalDeliveries: rider?.total_deliveries || 0,
    totalEarnings: rider?.total_earnings || 0,
    todayDeliveries: todayDelivered.length,
    todayEarnings,
    todayDistanceKm: Math.round(todayDistance * 10) / 10,
    weekDeliveries: weekDelivered.length,
    weekEarnings,
    outstandingPenaltyDebt: Number(rider?.outstanding_penalty_debt ?? 0),
  };
}

export const RIDER_ACTIVE_ORDER_COLUMNS =
  'id, friendly_id, order_status, customer_name, customer_phone, delivery_address, distance_km, rider_earning, lat, lng, manual_dispatch, batch_id, batch_index, rider_accepted_at, rider_id, delivery_code_required, pickup_otp_verified_at, rider_started_at, pickup_issue_at, customer_arrival_at, customer_arrival_lat, customer_arrival_lng, restaurant_arrived_at';

const RIDER_ACTIVE_ORDER_KEYS = [
  'id',
  'friendly_id',
  'order_status',
  'customer_name',
  'customer_phone',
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
  'customer_arrival_at',
  'customer_arrival_lat',
  'customer_arrival_lng',
  'restaurant_arrived_at',
] as const;

export function sanitizeRiderActiveOrder(row: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of RIDER_ACTIVE_ORDER_KEYS) {
    if (key in row && row[key] !== undefined) {
      // Customer phone is scoped to the active delivery only, after pickup
      // verification. Pending return access is served separately (until the
      // handback closes).
      if (key === 'customer_phone') {
        const deliveryActive =
          row.order_status === 'out_for_delivery' && row.pickup_otp_verified_at != null;
        if (!deliveryActive) continue;
      }
      out[key] = row[key];
    }
  }
  return out;
}

interface CallAttemptRow {
  order_id?: unknown;
  sequence?: unknown;
  attempted_at?: unknown;
}

interface CaseSummaryRow {
  id?: unknown;
  order_id?: unknown;
  status?: unknown;
  outcome?: unknown;
  wait_started_at?: unknown;
  wait_expires_at?: unknown;
  declared_at?: unknown;
  resolved_at?: unknown;
  evidence_object_path?: unknown;
  evidence_purged_at?: unknown;
  dispute_status?: unknown;
}

interface AlertOutboxRow {
  order_id?: unknown;
  status?: unknown;
  last_error?: unknown;
}

async function attachCustomerUnavailableContext(
  rows: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const orderIds = rows
    .map((row) => row.id)
    .filter((id): id is string => typeof id === 'string');
  if (orderIds.length === 0) return rows;

  const [attemptsRes, casesRes, alertsRes] = await Promise.all([
    Promise.resolve()
      .then(() =>
        supabaseAdmin
          .from('customer_unavailable_call_attempts')
          .select('order_id, sequence, attempted_at')
          .in('order_id', orderIds)
          .order('sequence', { ascending: true }),
      )
      .catch((err) => ({ data: null, error: err })),
    Promise.resolve()
      .then(() =>
        supabaseAdmin
          .from('customer_unavailable_cases')
          .select(
            'id, order_id, status, outcome, wait_started_at, wait_expires_at, declared_at, resolved_at, evidence_object_path, evidence_purged_at, dispute_status',
          )
          .in('order_id', orderIds),
      )
      .catch((err) => ({ data: null, error: err })),
    Promise.resolve()
      .then(() =>
        supabaseAdmin
          .from('whatsapp_outbox')
          .select('order_id, status, last_error')
          .in('order_id', orderIds)
          .eq('event_type', 'customer_unavailable_alert'),
      )
      .catch((err) => ({ data: null, error: err })),
  ]);

  const attemptRows = Array.isArray(attemptsRes?.data)
    ? (attemptsRes.data as unknown as CallAttemptRow[])
    : [];
  const caseRows = Array.isArray(casesRes?.data)
    ? (casesRes.data as unknown as CaseSummaryRow[])
    : [];
  const alertRows = Array.isArray(alertsRes?.data)
    ? (alertsRes.data as unknown as AlertOutboxRow[])
    : [];

  const attemptsByOrder = new Map<string, { count: number; last: string | null }>();
  for (const attempt of attemptRows) {
    if (typeof attempt.order_id !== 'string') continue;
    const entry = attemptsByOrder.get(attempt.order_id) ?? { count: 0, last: null };
    entry.count += 1;
    if (typeof attempt.attempted_at === 'string') entry.last = attempt.attempted_at;
    attemptsByOrder.set(attempt.order_id, entry);
  }

  const casesByOrder = new Map<string, CaseSummaryRow>();
  for (const c of caseRows) {
    if (typeof c.order_id === 'string') casesByOrder.set(c.order_id, c);
  }
  const alertsByOrder = new Map<string, AlertOutboxRow>();
  for (const a of alertRows) {
    if (typeof a.order_id === 'string') alertsByOrder.set(a.order_id, a);
  }

  return rows.map((row) => {
    const id = typeof row.id === 'string' ? row.id : '';
    const attempt = attemptsByOrder.get(id);
    const c = casesByOrder.get(id);
    const alert = alertsByOrder.get(id);
    const alertStatus = typeof alert?.status === 'string' ? alert.status : null;
    const summary = c
      ? {
          id: String(c.id ?? ''),
          status: String(c.status ?? ''),
          outcome: typeof c.outcome === 'string' ? c.outcome : null,
          wait_started_at: String(c.wait_started_at ?? ''),
          wait_expires_at: String(c.wait_expires_at ?? ''),
          declared_at: typeof c.declared_at === 'string' ? c.declared_at : null,
          resolved_at: typeof c.resolved_at === 'string' ? c.resolved_at : null,
          alert_status: alertStatus,
          alert_state:
            alertStatus === 'sent'
              ? 'sent'
              : alertStatus === 'pending' || alertStatus === 'sending'
                ? 'queued'
                : 'not_sent',
          alert_error: typeof alert?.last_error === 'string' ? alert.last_error : null,
          evidence_available: Boolean(c.evidence_object_path),
          evidence_purged: Boolean(c.evidence_purged_at),
          dispute_status: String(c.dispute_status ?? 'none'),
        }
      : null;
    if (!attempt && !summary) return row;
    return {
      ...row,
      ...(attempt
        ? {
            customer_call_attempt_count: attempt.count,
            customer_call_last_attempt_at: attempt.last,
          }
        : {}),
      ...(summary ? { customer_unavailable_case: summary } : {}),
    };
  });
}


interface BatchHoldRow {
  id?: unknown;
  batch_id?: unknown;
  active_order_id?: unknown;
  candidate_order_id?: unknown;
  started_at?: unknown;
  expires_at?: unknown;
  outcome?: unknown;
}

async function attachBatchHoldContext(
  rows: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const orderIds = rows
    .map((row) => row.id)
    .filter((id): id is string => typeof id === 'string');
  if (orderIds.length === 0) return rows;

  const holdsRes = await Promise.resolve()
    .then(() =>
      supabaseAdmin
        .from('batch_holds')
        .select('id, batch_id, active_order_id, candidate_order_id, started_at, expires_at, outcome')
        .in('active_order_id', orderIds)
        .is('outcome', null),
    )
    .catch((err) => ({ data: null, error: err }));

  const holdRows = Array.isArray(holdsRes?.data)
    ? (holdsRes.data as unknown as BatchHoldRow[])
    : [];
  const holdByOrder = new Map<string, BatchHoldRow>();
  for (const hold of holdRows) {
    if (typeof hold.active_order_id === 'string' && hold.outcome == null) {
      holdByOrder.set(hold.active_order_id, hold);
    }
  }

  return rows.map((row) => {
    const id = typeof row.id === 'string' ? row.id : '';
    const hold = holdByOrder.get(id);
    if (!hold) return row;
    return {
      ...row,
      batch_hold: {
        id: String(hold.id ?? ''),
        batch_id: String(hold.batch_id ?? ''),
        active_order_id: String(hold.active_order_id ?? ''),
        candidate_order_id: String(hold.candidate_order_id ?? ''),
        started_at: String(hold.started_at ?? ''),
        expires_at: String(hold.expires_at ?? ''),
      },
    };
  });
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
  const sanitized = ((data || []) as unknown as Record<string, unknown>[]).map(
    sanitizeRiderActiveOrder,
  );
  let withContext = sanitized;
  try {
    withContext = await attachCustomerUnavailableContext(withContext);
  } catch (err) {
    logger.warn('[riderDashboardRead] customer-unavailable context unavailable:', err);
  }
  try {
    return await attachBatchHoldContext(withContext);
  } catch (err) {
    logger.warn('[riderDashboardRead] batch-hold context unavailable:', err);
    return withContext;
  }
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
 * rider-wide (not week-scoped) and only rows without an applied or pending
 * reservation marker.
 */
export async function fetchUnappliedPenalties(riderId: string): Promise<UnappliedPenaltyReadResult> {
  const { data, error } = await supabaseAdmin
    .from('order_returns')
    .select('id, penalty_amount')
    .eq('rider_id', riderId)
    .gt('penalty_amount', 0)
    .is('penalty_applied_at', null)
    .is('penalty_applied_settlement_id', null)
    .is('penalty_reserved_settlement_id', null);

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
  serverNow?: string;
}

async function readDbNowIso(): Promise<string> {
  try {
    const rpc = (supabaseAdmin as unknown as {
      rpc?: (fn: string) => Promise<{ data?: unknown; error?: unknown }>;
    }).rpc;
    if (typeof rpc !== 'function') return new Date().toISOString();
    const { data, error } = await rpc('db_now');
    if (!error && typeof data === 'string') {
      const ms = Date.parse(data);
      if (Number.isFinite(ms)) return new Date(ms).toISOString();
    }
  } catch {
    // fall back to app clock when the DB clock helper is unavailable
  }
  return new Date().toISOString();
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

  const activeOrders =
    activeOrdersResult.status === 'fulfilled' ? activeOrdersResult.value : undefined;
  const hasActiveCustomerWait = Boolean(
    activeOrders?.some((o) => {
      const summary = o.customer_unavailable_case as { status?: string } | null | undefined;
      return summary?.status === 'active';
    }),
  );
  const hasBatchHold = Boolean(activeOrders?.some((o) => o.batch_hold != null));
  let serverNow: string | undefined;
  if (hasActiveCustomerWait || hasBatchHold) {
    try {
      serverNow = await withTimeout(readDbNowIso(), RIDER_DB_TIMEOUT_MS, 'rider db clock');
    } catch {
      serverNow = new Date().toISOString();
    }
  }

  return {
    success: true,
    authExpired: false,
    stats,
    activeOrders,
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
    ...(serverNow ? { serverNow } : {}),
  };
}

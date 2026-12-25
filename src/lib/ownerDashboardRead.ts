import { createHash } from 'node:crypto';
import { readOwnerOrders } from '@/lib/ownerOrdersRead';
import {
  readBatchRecommendations,
  readLostBatchAlerts,
  readPendingReturnOrderIds,
  type BatchRecommendationResult,
  type LostBatchAlert,
} from '@/lib/ownerAdvisoriesRead';
import {
  readCancelledFingerprintState,
  type CancelledFingerprintState,
  type CancelledFingerprintStateResult,
} from '@/lib/cancelledOrdersRead';
import { computeMonthlyUsage, type MonthlyUsageData } from '@/lib/monthlyUsage';
import type { OwnerOrderRow } from '@/lib/ownerOrderColumns';
import { logger } from '@/lib/logger';

export type OwnerDashboardSnapshotSection =
  | 'orders'
  | 'recommendations'
  | 'lostBatchAlerts'
  | 'pendingReturnIds'
  | 'usage'
  | 'cancelled';

export interface OwnerDashboardSnapshotOptions {
  query?: string;
  updatedSince?: string;
  includeOrders?: boolean;
  includeRecommendations?: boolean;
  includeLostBatchAlerts?: boolean;
  includePendingReturns?: boolean;
  includeUsage?: boolean;
  includeCancelled?: boolean;
}

export interface OwnerDashboardSnapshotData {
  orders: OwnerOrderRow[];
  recommendations: BatchRecommendationResult[];
  lostBatchAlerts: LostBatchAlert[];
  pendingReturnIds: string[];
  usage: MonthlyUsageData | null;
  cancelledFingerprint: string;
  failed?: Partial<Record<OwnerDashboardSnapshotSection, string>>;
}

export interface OwnerDashboardSnapshotResult {
  success: boolean;
  data?: OwnerDashboardSnapshotData;
  error?: string;
}

/**
 * Stable fingerprint of the unresolved-cancelled to-do state. Sorted by order
 * id so row order never changes it; any change to a refund/return field does.
 */
function computeCancelledFingerprint(
  state: CancelledFingerprintState,
): string {
  const sorted = [...state.orders].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  const payload = sorted.map((order) => {
    const ret = state.returns[order.id];
    return [
      order.id ?? null,
      order.updated_at ?? null,
      order.payment_status ?? null,
      order.refund_status ?? null,
      order.refunded_amount ?? null,
      order.cancellation_refund_amount ?? null,
      ret?.status ?? null,
      ret?.confirmed_by ?? null,
      ret?.force_closed_at ?? null,
      ret?.penalty_amount ?? null,
      ret?.handed_back_at ?? null,
    ];
  });
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/**
 * Shared unauthenticated reader for the consolidated owner dashboard snapshot.
 * Callers must enforce verifyAdminSession() before invoking.
 */
export async function readOwnerDashboardSnapshot(
  options: OwnerDashboardSnapshotOptions = {},
): Promise<OwnerDashboardSnapshotResult> {
  try {
    const query = typeof options.query === 'string' ? options.query : undefined;
    const updatedSince = typeof options.updatedSince === 'string' ? options.updatedSince : undefined;
    const includeOrders = options.includeOrders !== false;
    const includeRecommendations = options.includeRecommendations !== false;
    const includeLostBatchAlerts = options.includeLostBatchAlerts !== false;
    const includePendingReturns = options.includePendingReturns !== false;
    const includeUsage = options.includeUsage !== false;
    const includeCancelled = options.includeCancelled !== false;

    type OrdersReadResult = { success: boolean; data?: OwnerOrderRow[]; error?: string };
    type RecsReadResult = {
      success: boolean;
      data?: BatchRecommendationResult[];
      error?: string;
    };
    type AlertsReadResult = { success: boolean; data?: LostBatchAlert[]; error?: string };
    type ReturnsReadResult = { success: boolean; data?: string[]; error?: string };
    type CancelledReadResult = CancelledFingerprintStateResult | { success: true; data: undefined };

    const ordersRead: Promise<OrdersReadResult> = includeOrders
      ? readOwnerOrders({ query, updatedSince }).catch((err) => {
          logger.error('[readOwnerDashboardSnapshot] orders read failed:', err);
          return { success: false, error: 'Orders unavailable' };
        })
      : Promise.resolve({ success: true, data: [] });

    const recommendationsRead: Promise<RecsReadResult> = includeRecommendations
      ? readBatchRecommendations().catch((err) => {
          logger.error('[readOwnerDashboardSnapshot] recommendations read failed:', err);
          return { success: false, error: 'Recommendations unavailable' };
        })
      : Promise.resolve({ success: true, data: [] });

    const alertsRead: Promise<AlertsReadResult> = includeLostBatchAlerts
      ? readLostBatchAlerts().catch((err) => {
          logger.error('[readOwnerDashboardSnapshot] lost-batch alerts read failed:', err);
          return { success: false, error: 'Alerts unavailable' };
        })
      : Promise.resolve({ success: true, data: [] });

    const pendingRead: Promise<ReturnsReadResult> = includePendingReturns
      ? readPendingReturnOrderIds().catch((err) => {
          logger.error('[readOwnerDashboardSnapshot] pending returns read failed:', err);
          return { success: false, error: 'Returns unavailable' };
        })
      : Promise.resolve({ success: true, data: [] });

    const cancelledRead: Promise<CancelledReadResult> = includeCancelled
      ? readCancelledFingerprintState()
          .then((result): CancelledReadResult => {
            if (!result.success) {
              return { success: false, error: result.error ?? 'Cancelled unavailable' };
            }
            return { success: true, data: result.data };
          })
          .catch((err) => {
            logger.error('[readOwnerDashboardSnapshot] cancelled fingerprint read failed:', err);
            return { success: false, error: 'Cancelled unavailable' };
          })
      : Promise.resolve({ success: true, data: undefined });

    const [
      ordersResult,
      recommendationsResult,
      alertsResult,
      pendingResult,
      usageResult,
      cancelledResult,
    ] = await Promise.all([
      ordersRead,
      recommendationsRead,
      alertsRead,
      pendingRead,
      includeUsage ? computeMonthlyUsage() : Promise.resolve(null),
      cancelledRead,
    ]);

    const failed: Partial<Record<OwnerDashboardSnapshotSection, string>> = {};
    if (!ordersResult.success) failed.orders = ordersResult.error ?? 'Orders unavailable';
    if (!recommendationsResult.success) {
      failed.recommendations = recommendationsResult.error ?? 'Recommendations unavailable';
    }
    if (!alertsResult.success) {
      failed.lostBatchAlerts = alertsResult.error ?? 'Alerts unavailable';
    }
    if (!pendingResult.success) {
      failed.pendingReturnIds = pendingResult.error ?? 'Returns unavailable';
    }
    if (includeUsage && (!usageResult || !usageResult.success)) {
      failed.usage = usageResult?.error ?? 'Usage unavailable';
    }
    if (!cancelledResult.success) {
      failed.cancelled = cancelledResult.error ?? 'Cancelled unavailable';
    }

    const cancelledFingerprint =
      cancelledResult.success && cancelledResult.data
        ? computeCancelledFingerprint(cancelledResult.data)
        : '';

    const data: OwnerDashboardSnapshotData = {
      orders: ordersResult.success ? (ordersResult.data ?? []) : [],
      recommendations: recommendationsResult.success ? (recommendationsResult.data ?? []) : [],
      lostBatchAlerts: alertsResult.success ? (alertsResult.data ?? []) : [],
      pendingReturnIds: pendingResult.success ? (pendingResult.data ?? []) : [],
      usage: includeUsage && usageResult?.success ? (usageResult.data ?? null) : null,
      cancelledFingerprint,
    };
    if (Object.keys(failed).length > 0) data.failed = failed;

    return { success: true, data };
  } catch (err) {
    logger.error('[readOwnerDashboardSnapshot] failed:', err);
    return { success: false, error: 'Failed to load dashboard snapshot' };
  }
}

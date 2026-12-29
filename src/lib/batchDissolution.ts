import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { logger } from '@/lib/logger';
import {
  calculateTripPayout,
  DEFAULT_PEAK_PAY_AMOUNT,
  DEFAULT_RETURN_PAY_PER_KM,
  type RiderPayoutConfig,
} from '@/lib/riderPayout';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import { estimateRoadRoute } from '@/lib/batch';
import { getGoogleMapsRouteData } from '@/lib/distanceRoutes';
import { fetchLegRouteCached, legRouteKey } from '@/lib/tripRouteCache';

export interface BatchMember {
  id: string;
  order_status: string;
  distance_km: number | null;
  duration_seconds?: number | null;
  lat: number | null;
  lng: number | null;
  prep_deadline?: string | null;
  eta_minutes?: number | null;
  rider_earning?: number | null;
  rider_base_pay?: number | null;
  rider_return_pay?: number | null;
  rider_peak_pay?: number | null;
}

function toFiniteOrNull(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

export function survivorSnapshotArgs(member: BatchMember | null) {
  if (!member) {
    return {
      p_expected_survivor_id: null,
      p_expected_survivor_status: null,
      p_expected_survivor_distance_km: null,
      p_expected_survivor_duration_seconds: null,
      p_expected_survivor_lat: null,
      p_expected_survivor_lng: null,
      p_expected_survivor_prep_deadline: null,
      p_expected_survivor_eta_minutes: null,
      p_expected_survivor_rider_earning: null,
      p_expected_survivor_rider_base_pay: null,
      p_expected_survivor_rider_return_pay: null,
      p_expected_survivor_rider_peak_pay: null,
    };
  }
  return {
    p_expected_survivor_id: member.id,
    p_expected_survivor_status: member.order_status,
    p_expected_survivor_distance_km: toFiniteOrNull(member.distance_km),
    p_expected_survivor_duration_seconds: toFiniteOrNull(member.duration_seconds),
    p_expected_survivor_lat: toFiniteOrNull(member.lat),
    p_expected_survivor_lng: toFiniteOrNull(member.lng),
    p_expected_survivor_prep_deadline: member.prep_deadline ?? null,
    p_expected_survivor_eta_minutes: toFiniteOrNull(member.eta_minutes),
    p_expected_survivor_rider_earning: toFiniteOrNull(member.rider_earning),
    p_expected_survivor_rider_base_pay: toFiniteOrNull(member.rider_base_pay),
    p_expected_survivor_rider_return_pay: toFiniteOrNull(member.rider_return_pay),
    p_expected_survivor_rider_peak_pay: toFiniteOrNull(member.rider_peak_pay),
  };
}

export function payoutSnapshotArgs(config: RiderPayoutConfig | null) {
  if (!config) {
    return {
      p_expected_base_flat_up_to_2_km: null,
      p_expected_base_per_km_above_2: null,
      p_expected_return_pay_enabled: null,
      p_expected_return_pay_per_km: null,
      p_expected_peak_pay_enabled: null,
      p_expected_peak_pay_start: null,
      p_expected_peak_pay_end: null,
      p_expected_peak_pay_amount: null,
    };
  }
  return {
    p_expected_base_flat_up_to_2_km: config.flatUpTo2Km,
    p_expected_base_per_km_above_2: config.perKmAbove2,
    p_expected_return_pay_enabled: Boolean(config.returnPayEnabled),
    p_expected_return_pay_per_km: config.returnPayPerKm ?? DEFAULT_RETURN_PAY_PER_KM,
    p_expected_peak_pay_enabled: Boolean(config.peakPayEnabled),
    p_expected_peak_pay_start: config.peakPayStart ?? null,
    p_expected_peak_pay_end: config.peakPayEnd ?? null,
    p_expected_peak_pay_amount: config.peakPayAmount ?? DEFAULT_PEAK_PAY_AMOUNT,
  };
}

export interface SoloMetrics {
  earning: number | null;
  basePay: number | null;
  returnPay: number | null;
  durationSeconds: number | null;
  etaMinutes: number | null;
}

/**
 * Restore the surviving stop's solo pay and ETA after the batch dissolves.
 * Distance prefers the row's stored value; ETA needs a fresh resto→stop route
 * because the stored duration belongs to the batched trip. Falls back to the
 * advisory haversine estimate when the route is unavailable.
 */
export async function soloMetrics(
  member: BatchMember,
  payoutConfig?: RiderPayoutConfig,
): Promise<SoloMetrics> {
  let distanceKm = Number(member.distance_km);
  let durationSeconds: number | null = null;

  if (Number.isFinite(member.lat) && Number.isFinite(member.lng)) {
    // Deferred: restoLocation evaluates unstable_cache at module scope, which
    // action unit tests importing this module do not shim.
    const { getRestoCoordinatesFromDb } = await import('@/lib/restoLocation');
    const resto = await getRestoCoordinatesFromDb();
    const dest = { lat: member.lat as number, lng: member.lng as number };
    const route = await fetchLegRouteCached(legRouteKey(resto, dest), () =>
      getGoogleMapsRouteData(resto.lat, resto.lng, dest.lat, dest.lng),
    ).catch(() => null);

    if (route) {
      durationSeconds = route.durationSeconds;
      if (!Number.isFinite(distanceKm) || distanceKm <= 0) distanceKm = route.distanceKm;
    } else {
      const estimate = estimateRoadRoute(resto, dest);
      durationSeconds = estimate.durationSeconds;
      if (!Number.isFinite(distanceKm) || distanceKm <= 0) distanceKm = estimate.distanceKm;
    }
  }

  let earning: number | null = null;
  let basePay: number | null = null;
  let returnPay: number | null = null;
  if (Number.isFinite(distanceKm) && distanceKm > 0) {
    try {
      const frozenPeakPay = Number(member.rider_peak_pay ?? 0);
      const config = payoutConfig ?? (await getRiderPayoutConfig());
      const payout = calculateTripPayout(distanceKm, config, { frozenPeakPay });
      earning = payout.total;
      basePay = payout.basePay;
      returnPay = payout.returnPay;
    } catch {
      earning = null;
      basePay = null;
      returnPay = null;
    }
  }

  const roundedDuration = durationSeconds === null ? null : Math.round(durationSeconds);
  return {
    earning,
    basePay,
    returnPay,
    durationSeconds: roundedDuration,
    etaMinutes: roundedDuration === null ? null : Math.max(1, Math.ceil(roundedDuration / 60)),
  };
}

export interface SoloMetricsPayload {
  [key: string]: string | number | null;
  order_id: string;
  earning: number | null;
  base_pay: number | null;
  return_pay: number | null;
  duration_seconds: number | null;
  eta_minutes: number | null;
}

interface LegacyBatchMemberRow extends BatchMember {
  rider_id: string | null;
  pickup_otp_verified_at: string | null;
  rider_started_at: string | null;
  pickup_issue_at: string | null;
  batch_index: number | null;
}

/**
 * Compute solo metrics only for an invalid pre-pickup batch. Valid ready pairs
 * and any batch containing collected/out-for-delivery/delivered/uncertain
 * parcels return null so callers leave them untouched.
 */
export async function soloMetricsForInvalidPrePickupBatch(
  batchId: string,
): Promise<SoloMetricsPayload[] | null> {
  try {
    const [batchResult, memberResult] = await Promise.all([
      supabaseAdmin
        .from('batches')
        .select('id, rider_id')
        .eq('id', batchId)
        .single(),
      supabaseAdmin
        .from('orders')
        .select('id, order_status, rider_id, distance_km, lat, lng, rider_peak_pay, pickup_otp_verified_at, rider_started_at, pickup_issue_at, batch_index')
        .eq('batch_id', batchId),
    ]);

    if (memberResult.error) {
      logger.error(`[soloMetricsForInvalidPrePickupBatch] member lookup failed for batch ${batchId}:`, memberResult.error);
      return null;
    }

    const members = (memberResult.data ?? []) as LegacyBatchMemberRow[];
    if (members.length === 0) return null;

    const collectedOrUncertain = members.some(
      (m) =>
        m.order_status === 'out_for_delivery' ||
        m.order_status === 'delivered' ||
        m.pickup_otp_verified_at != null ||
        m.rider_started_at != null,
    );
    if (collectedOrUncertain) return null;

    const batchRiderId = batchResult.error ? null : (batchResult.data as { rider_id?: string | null } | null)?.rider_id ?? null;
    const validPrePickup =
      batchRiderId != null &&
      members.length === 2 &&
      new Set(members.map((m) => m.batch_index)).size === 2 &&
      members.every(
        (m) =>
          m.order_status === 'ready' &&
          m.rider_id === batchRiderId &&
          m.pickup_issue_at == null &&
          (m.batch_index === 1 || m.batch_index === 2),
      );
    if (validPrePickup) return null;

    const survivors = members.filter(
      (m) =>
        m.rider_id != null &&
        m.order_status !== 'cancelled' &&
        m.order_status !== 'delivered' &&
        m.order_status !== 'out_for_delivery',
    );
    if (survivors.length === 0) return null;

    const payloads = await Promise.all(
      survivors.map(async (member): Promise<SoloMetricsPayload | null> => {
        try {
          const metrics = await soloMetrics(member);
          if (
            metrics.earning == null &&
            metrics.basePay == null &&
            metrics.returnPay == null &&
            metrics.durationSeconds == null &&
            metrics.etaMinutes == null
          ) {
            return null;
          }
          return {
            order_id: member.id,
            earning: metrics.earning,
            base_pay: metrics.basePay,
            return_pay: metrics.returnPay,
            duration_seconds: metrics.durationSeconds,
            eta_minutes: metrics.etaMinutes,
          };
        } catch (err) {
          logger.error(`[soloMetricsForInvalidPrePickupBatch] solo metrics failed for order ${member.id}:`, err);
          return null;
        }
      }),
    );

    const nonEmpty = payloads.filter((p): p is SoloMetricsPayload => p !== null);
    return nonEmpty.length > 0 ? nonEmpty : null;
  } catch (err) {
    logger.error(`[soloMetricsForInvalidPrePickupBatch] unexpected failure for batch ${batchId}:`, err);
    return null;
  }
}

interface CancelCleanupRpcRow {
  ok?: boolean;
  reason?: string;
}

/**
 * Release a cancelled (or soft-deleted) stop and its surviving sibling from a
 * batch through the atomic `cancel_order_batch_cleanup_v2` RPC.
 *
 * Works pre-pickup and post-partial-pickup: a collected out_for_delivery
 * survivor keeps its status/pickup proof and gets solo payout/duration/ETA
 * restored, clearing the sequential stop guard. Cancelled and delivered rows
 * never have earnings rewritten.
 *
 * Idempotent by design: a missing/already-cleared membership is a success
 * no-op — the caller's cancel must never fail because cleanup raced. Raw DB
 * errors stay in server logs; callers get a human message.
 */
export async function dissolveBatchForOrder(
  orderId: string,
  batchId: string,
): Promise<{ success: boolean; error?: string }> {
  const failure = 'Could not release the other stop from this batch.';
  try {
    const { data, error } = await supabaseAdmin
      .from('orders')
      .select('id, order_status, distance_km, duration_seconds, lat, lng, prep_deadline, eta_minutes, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay')
      .eq('batch_id', batchId);

    if (error) {
      logger.error(`[dissolveBatchForOrder] member lookup failed for batch ${batchId}:`, error);
      return { success: false, error: failure };
    }

    const members = (data ?? []) as BatchMember[];
    if (members.length === 0) return { success: true };

    const survivor = members.find(
      (m) => m.id !== orderId && m.order_status !== 'cancelled' && m.order_status !== 'delivered',
    );
    let solo: Awaited<ReturnType<typeof soloMetrics>> | null = null;
    let payoutConfig: RiderPayoutConfig | null = null;
    if (survivor) {
      try {
        payoutConfig = await getRiderPayoutConfig();
        solo = await soloMetrics(survivor, payoutConfig);
      } catch (err) {
        logger.error(`[dissolveBatchForOrder] solo metrics failed for order ${survivor.id}:`, err);
      }
    }

    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc('cancel_order_batch_cleanup_v2', {
      p_order_id: orderId,
      p_survivor_earning: solo?.earning ?? null,
      p_survivor_base_pay: solo?.basePay ?? null,
      p_survivor_return_pay: solo?.returnPay ?? null,
      p_survivor_duration_seconds: solo?.durationSeconds ?? null,
      p_survivor_eta_minutes: solo?.etaMinutes ?? null,
      ...survivorSnapshotArgs(survivor ?? null),
      ...payoutSnapshotArgs(survivor ? payoutConfig : null),
    });

    if (rpcError) {
      logger.error(`[dissolveBatchForOrder] cancel_order_batch_cleanup_v2 failed for order ${orderId}:`, rpcError);
      return { success: false, error: failure };
    }

    const rows = (Array.isArray(rpcData) ? rpcData : rpcData ? [rpcData] : []) as CancelCleanupRpcRow[];
    const outcome = rows[0];
    if (outcome && outcome.ok === false) {
      logger.error(
        `[dissolveBatchForOrder] cancel_order_batch_cleanup_v2 refused for order ${orderId}: ${outcome.reason ?? 'unknown'}`,
      );
      return { success: false, error: failure };
    }

    return { success: true };
  } catch (err) {
    logger.error(`[dissolveBatchForOrder] unexpected failure for order ${orderId}:`, err);
    return { success: false, error: failure };
  }
}

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { logger } from '@/lib/logger';
import { calculateTripPayout } from '@/lib/riderPayout';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import { estimateRoadRoute } from '@/lib/batch';
import { getGoogleMapsRouteData } from '@/lib/distanceRoutes';
import { fetchLegRouteCached, legRouteKey } from '@/lib/tripRouteCache';

export interface BatchMember {
  id: string;
  order_status: string;
  distance_km: number | null;
  lat: number | null;
  lng: number | null;
  rider_peak_pay?: number | null;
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
export async function soloMetrics(member: BatchMember): Promise<SoloMetrics> {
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
      const payout = calculateTripPayout(distanceKm, await getRiderPayoutConfig(), { frozenPeakPay });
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

interface CancelCleanupRpcRow {
  ok?: boolean;
  reason?: string;
}

/**
 * Release a cancelled (or soft-deleted) stop and its surviving sibling from a
 * batch through the atomic `cancel_order_batch_cleanup` RPC.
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
      .select('id, order_status, distance_km, lat, lng, rider_peak_pay')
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
    if (survivor) {
      try {
        solo = await soloMetrics(survivor);
      } catch (err) {
        logger.error(`[dissolveBatchForOrder] solo metrics failed for order ${survivor.id}:`, err);
      }
    }

    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc('cancel_order_batch_cleanup', {
      p_order_id: orderId,
      p_survivor_earning: solo?.earning ?? null,
      p_survivor_base_pay: solo?.basePay ?? null,
      p_survivor_return_pay: solo?.returnPay ?? null,
      p_survivor_duration_seconds: solo?.durationSeconds ?? null,
      p_survivor_eta_minutes: solo?.etaMinutes ?? null,
    });

    if (rpcError) {
      logger.error(`[dissolveBatchForOrder] cancel_order_batch_cleanup failed for order ${orderId}:`, rpcError);
      return { success: false, error: failure };
    }

    const rows = (Array.isArray(rpcData) ? rpcData : rpcData ? [rpcData] : []) as CancelCleanupRpcRow[];
    const outcome = rows[0];
    if (outcome && outcome.ok === false) {
      logger.error(
        `[dissolveBatchForOrder] cancel_order_batch_cleanup refused for order ${orderId}: ${outcome.reason ?? 'unknown'}`,
      );
      return { success: false, error: failure };
    }

    return { success: true };
  } catch (err) {
    logger.error(`[dissolveBatchForOrder] unexpected failure for order ${orderId}:`, err);
    return { success: false, error: failure };
  }
}

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { resolveBatchGate, estimateOnlyMatrixFetch, type GatePair } from '@/lib/batchMatrix';
import { findLostBatchPairs, type BatchableOrder, type LatLng } from '@/lib/batch';
import { priceTrip } from '@/lib/batchPricing';
import { getRestoCoordinates } from '@/lib/validation';
import { logger } from '@/lib/logger';
import { calculateTripPayout } from '@/lib/riderPayout';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';

export interface BatchRecommendationResult {
  kind: 'combine';
  orderBId: string;
  riderId: string;
  riderName: string;
  orderAId: string;
  tripKm: number;
}

export interface LostBatchAlert {
  kind: 'merge';
  riderId: string;
  riderName: string;
  orderAId: string;
  orderBId: string;
  tripKm: number;
  soloA: number;
  soloB: number;
  tripEarning: number;
}

export interface BatchOrderRow {
  id: string;
  order_status: string | null;
  rider_id: string | null;
  batch_id: string | null;
  lat: number | null;
  lng: number | null;
  distance_km: number | null;
  duration_seconds: number | null;
  prep_deadline: string | null;
  rider_accepted_at: string | null;
  food_ready_at: string | null;
  rider_peak_pay?: number | null;
}

export const BATCH_ORDER_COLS =
  'id, order_status, rider_id, batch_id, lat, lng, distance_km, duration_seconds, prep_deadline, rider_accepted_at, food_ready_at, rider_peak_pay';

export function toBatchableOrder(row: BatchOrderRow): BatchableOrder {
  return {
    id: row.id,
    order_status: row.order_status,
    rider_id: row.rider_id,
    batch_id: row.batch_id,
    lat: row.lat,
    lng: row.lng,
    distance_km: row.distance_km,
    rider_accepted_at: row.rider_accepted_at,
    food_ready_at: row.food_ready_at,
  };
}

export type ResolveBatchGateFn = typeof resolveBatchGate;

/**
 * Shared server-side reader for owner combine recommendations.
 * Used by both `GET /api/admin/batch-recommendations` and `getBatchRecommendations`.
 */
export async function readBatchRecommendations(
  gateFn: ResolveBatchGateFn = resolveBatchGate,
): Promise<{
  success: boolean;
  data?: BatchRecommendationResult[];
  error?: string;
}> {
  try {
    let resto: LatLng;
    try {
      resto = getRestoCoordinates();
    } catch {
      return { success: false, error: 'Restaurant location is not configured' };
    }

    const { data: candidates, error: candError } = await supabaseAdmin
      .from('orders')
      .select(BATCH_ORDER_COLS)
      .eq('order_status', 'ready')
      .is('rider_id', null)
      .is('rapido_booked_at', null)
      .is('batch_id', null)
      .is('deleted_at', null);

    if (candError) return { success: false, error: candError.message };
    if (!candidates || candidates.length === 0) return { success: true, data: [] };

    const { data: anchorRows, error: anchorError } = await supabaseAdmin
      .from('orders')
      .select(BATCH_ORDER_COLS)
      .in('order_status', ['preparing', 'ready'])
      .not('rider_id', 'is', null)
      .is('batch_id', null)
      .is('deleted_at', null);

    if (anchorError) return { success: false, error: anchorError.message };
    if (!anchorRows || anchorRows.length === 0) return { success: true, data: [] };

    const riderIds = Array.from(
      new Set(
        anchorRows
          .map((a) => a.rider_id)
          .filter((id): id is string => id !== null),
      ),
    );

    const { data: activeRows, error: activeError } = await supabaseAdmin
      .from('orders')
      .select('rider_id')
      .in('rider_id', riderIds)
      .not('order_status', 'in', '("delivered","cancelled")');

    if (activeError) return { success: false, error: activeError.message };

    const activeCountByRider = new Map<string, number>();
    for (const row of (activeRows ?? []) as Array<{ rider_id: string | null }>) {
      if (row.rider_id === null) continue;
      activeCountByRider.set(row.rider_id, (activeCountByRider.get(row.rider_id) ?? 0) + 1);
    }

    const { data: riderRows, error: riderError } = await supabaseAdmin
      .from('riders')
      .select('id, name, current_location, is_online, is_active')
      .in('id', riderIds);

    if (riderError) return { success: false, error: riderError.message };

    const riderLookup = new Map(
      (riderRows || [])
        .filter((r) => r.is_online === true && r.is_active !== false)
        .map((r) => [r.id, r.name || ''] as const),
    );

    const anchors = anchorRows.map(toBatchableOrder);

    const byRider = new Map<string, BatchableOrder[]>();
    for (const anchor of anchors) {
      if (anchor.rider_id === null) continue;
      const group = byRider.get(anchor.rider_id) ?? [];
      group.push(anchor);
      byRider.set(anchor.rider_id, group);
    }
    const singleAnchors: Array<{ riderId: string; orderA: BatchableOrder; orderARow: BatchOrderRow }> = [];
    const anchorRowById = new Map(anchorRows.map((r) => [r.id, r] as const));
    for (const [riderId, orders] of byRider) {
      if (orders.length !== 1) continue;
      if (!riderLookup.has(riderId)) continue;
      if ((activeCountByRider.get(riderId) ?? 0) >= 2) continue;
      singleAnchors.push({ riderId, orderA: orders[0], orderARow: anchorRowById.get(orders[0].id)! });
    }

    const pairs: GatePair[] = [];
    const riderByPairKey = new Map<string, string>();
    for (const candidate of candidates) {
      const orderB = toBatchableOrder(candidate);
      if (orderB.lat == null || orderB.lng == null) continue;
      for (const anchor of singleAnchors) {
        if (anchor.orderA.lat == null || anchor.orderA.lng == null) continue;
        const anchorRow = anchorRowById.get(anchor.orderA.id);
        if (!anchorRow) continue;
        const key = `${anchor.orderA.id}:${orderB.id}`;
        pairs.push({
          key,
          orderA: {
            id: anchor.orderA.id,
            lat: anchor.orderA.lat,
            lng: anchor.orderA.lng,
            distance_km: anchor.orderA.distance_km,
            duration_seconds: anchorRow.duration_seconds,
            prep_deadline: anchorRow.prep_deadline,
            order_status: anchorRow.order_status,
          },
          orderB: {
            id: orderB.id,
            lat: orderB.lat,
            lng: orderB.lng,
            distance_km: orderB.distance_km,
            duration_seconds: candidate.duration_seconds,
            prep_deadline: candidate.prep_deadline,
            order_status: candidate.order_status,
          },
        });
        riderByPairKey.set(key, anchor.riderId);
      }
    }

    const verdicts = await gateFn(
      'owner:recommendations',
      resto,
      pairs,
      estimateOnlyMatrixFetch,
      { includeFirstPrep: true },
    );

    const results: BatchRecommendationResult[] = [];
    for (const p of pairs) {
      const verdict = verdicts.get(p.key);
      if (!verdict || !verdict.feasible) continue;
      const riderId = riderByPairKey.get(p.key)!;
      results.push({
        kind: 'combine',
        orderBId: p.orderB.id,
        riderId,
        riderName: riderLookup.get(riderId) || '',
        orderAId: p.orderA.id,
        tripKm: Math.round(verdict.tripKm * 100) / 100,
      });
    }
    return { success: true, data: results };
  } catch (err) {
    logger.error('[readBatchRecommendations] failed:', err);
    return { success: false, error: 'Failed to load batch recommendations' };
  }
}

/**
 * Shared server-side reader for post-hoc lost-batch merge alerts.
 * Used by both `GET /api/admin/lost-batch-alerts` and `getLostBatchAlerts`.
 */
export async function readLostBatchAlerts(
  gateFn: ResolveBatchGateFn = resolveBatchGate,
): Promise<{
  success: boolean;
  data?: LostBatchAlert[];
  error?: string;
}> {
  try {
    let resto: LatLng;
    try {
      resto = getRestoCoordinates();
    } catch {
      return { success: false, error: 'Restaurant location is not configured' };
    }

    const { data: heldRows, error: heldError } = await supabaseAdmin
      .from('orders')
      .select(BATCH_ORDER_COLS)
      .in('order_status', ['preparing', 'ready'])
      .not('rider_id', 'is', null)
      .is('rapido_booked_at', null)
      .is('batch_id', null)
      .is('deleted_at', null);

    if (heldError) return { success: false, error: heldError.message };
    if (!heldRows || heldRows.length === 0) return { success: true, data: [] };

    const riderIds = Array.from(
      new Set(
        heldRows
          .map((o) => o.rider_id)
          .filter((id): id is string => id !== null),
      ),
    );

    const { data: riderRows, error: riderError } = await supabaseAdmin
      .from('riders')
      .select('id, name, is_active, is_online')
      .in('id', riderIds);

    if (riderError) return { success: false, error: riderError.message };

    const riderLookup = new Map(
      (riderRows || [])
        .filter((r) => r.is_active !== false && r.is_online === true)
        .map((r) => [r.id, r.name || '']),
    );

    const held = heldRows
      .map(toBatchableOrder)
      .filter((o) => o.rider_id !== null && riderLookup.has(o.rider_id));
    const heldRowById = new Map(heldRows.map((r) => [r.id, r] as const));
    const pairsFromFindLostBatchPairs = findLostBatchPairs(held);

    const pairs: GatePair[] = [];
    const riderByPairKey = new Map<string, string>();
    for (const lostPair of pairsFromFindLostBatchPairs) {
      const rowA = heldRowById.get(lostPair.orderA.id);
      const rowB = heldRowById.get(lostPair.orderB.id);
      if (!rowA || !rowB) continue;
      const key = `${lostPair.orderA.id}:${lostPair.orderB.id}`;
      pairs.push({
        key,
        orderA: {
          id: lostPair.orderA.id,
          lat: lostPair.orderA.lat,
          lng: lostPair.orderA.lng,
          distance_km: lostPair.orderA.distance_km,
          duration_seconds: rowA.duration_seconds,
          prep_deadline: rowA.prep_deadline,
          order_status: rowA.order_status,
        },
        orderB: {
          id: lostPair.orderB.id,
          lat: lostPair.orderB.lat,
          lng: lostPair.orderB.lng,
          distance_km: lostPair.orderB.distance_km,
          duration_seconds: rowB.duration_seconds,
          prep_deadline: rowB.prep_deadline,
          order_status: rowB.order_status,
        },
      });
      riderByPairKey.set(key, lostPair.riderId);
    }

    const verdicts = await gateFn(
      'owner:alerts',
      resto,
      pairs,
      estimateOnlyMatrixFetch,
      { includeFirstPrep: true },
    );

    const alerts: LostBatchAlert[] = [];
    const payoutConfig = await getRiderPayoutConfig();
    for (const p of pairs) {
      const verdict = verdicts.get(p.key);
      if (!verdict || !verdict.feasible) continue;
      const riderId = riderByPairKey.get(p.key)!;
      const firstIsA = verdict.firstIsA !== false;
      const distFirst = firstIsA ? verdict.distA : verdict.distB;
      const distSecond = firstIsA ? verdict.distB : verdict.distA;
      const rowA = heldRowById.get(p.orderA.id);
      const rowB = heldRowById.get(p.orderB.id);
      const peakA = Number(rowA?.rider_peak_pay ?? 0);
      const peakB = Number(rowB?.rider_peak_pay ?? 0);
      const peakFirst = firstIsA ? peakA : peakB;
      const peakSecond = firstIsA ? peakB : peakA;
      alerts.push({
        kind: 'merge',
        riderId,
        riderName: riderLookup.get(riderId) || '',
        orderAId: p.orderA.id,
        orderBId: p.orderB.id,
        tripKm: Math.round(verdict.tripKm * 100) / 100,
        soloA: calculateTripPayout(verdict.distA, payoutConfig, { frozenPeakPay: peakA }).total,
        soloB: calculateTripPayout(verdict.distB, payoutConfig, { frozenPeakPay: peakB }).total,
        tripEarning: priceTrip(distFirst, distSecond, payoutConfig, {
          peakPayA: peakFirst,
          peakPayB: peakSecond,
        }).tripEarning,
      });
    }
    return { success: true, data: alerts };
  } catch (err) {
    logger.error('[readLostBatchAlerts] failed:', err);
    return { success: false, error: 'Failed to load lost-batch alerts' };
  }
}

/**
 * Shared server-side reader for order IDs with a pending food-return.
 * Used by both `GET /api/admin/pending-returns` and `getPendingReturnOrderIds`.
 */
export async function readPendingReturnOrderIds(): Promise<{
  success: boolean;
  data?: string[];
  error?: string;
}> {
  try {
    const { data, error } = await supabaseAdmin
      .from('order_returns')
      .select('order_id')
      .eq('status', 'pending');
    if (error) return { success: false, error: error.message };
    return { success: true, data: (data ?? []).map((r) => r.order_id) };
  } catch (err) {
    logger.error('[readPendingReturnOrderIds] failed:', err);
    return { success: false, error: 'Failed to load returns' };
  }
}

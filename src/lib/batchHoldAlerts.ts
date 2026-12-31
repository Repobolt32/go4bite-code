import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { logger } from '@/lib/logger';
import { getRestoCoordinates } from '@/lib/validation';
import { isAutomaticBatchingEnabled } from '@/lib/batchingConfig';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import {
  resolveCachedOrEstimatedLeg,
  selectBestSecondOrderOffer,
  type SecondOrderOffer,
} from '@/lib/automaticBatch';
import {
  closedPickupCodeIds,
  isActiveOrderEligibleForSecondOrder,
  isCandidateOrderEligibleForSecondOrder,
  isCandidateRejectedForCurrentTrip,
  toOrderSnapshot,
  toRiderLocationSnapshot,
  activeTripStartIso,
  type ClosedPickupCodeRow,
  type RiderOfferRejectionRow,
  type SecondOrderOrderRow,
} from '@/lib/secondOrderOffer';
import { isInvalidPrePickupBatch } from '@/lib/batchDissolution';
import { resolveRiderProfileLock } from '@/lib/cancellation';
import { isRiderAtRestaurantForHold } from '@/lib/restaurantBatchHolds';
import { notifyRiderOfHoldOffer } from '@/lib/riderPush';

const ORDER_COLUMNS =
  'id, order_status, rider_id, restaurant_id, batch_id, lat, lng, distance_km, duration_seconds, prep_deadline, accepted_at, rider_accepted_at, created_at, eta_minutes, rider_earning, rider_peak_pay, rapido_booked_at, pickup_otp_verified_at, rider_started_at, pickup_issue_at, food_ready_at, restaurant_arrived_at, restaurant_arrival_lat, restaurant_arrival_lng, batching_suppressed_at';

interface RiderRow {
  is_online?: boolean | null;
  is_active?: boolean | null;
  outstanding_penalty_debt?: number | null;
  order_returns?: { status?: string | null; created_at?: string | null }[] | null;
  current_location?: unknown;
  location_updated_at?: string | null;
}

async function getDbNow(): Promise<Date> {
  try {
    const { data, error } = await supabaseAdmin.rpc('db_now');
    if (!error && typeof data === 'string') {
      const parsed = new Date(data);
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
  } catch {
    // fall through
  }
  return new Date();
}

export interface HoldOfferEvaluation {
  eligible: boolean;
  offer: SecondOrderOffer | null;
  reason?: string;
}

/**
 * Server-only re-evaluation of a rider's restaurant batch-hold second-order
 * offer. Never creates assignments or holds; reuses existing offer/pricing
 * rules with the hold-mode window and eligibility gates.
 */
export async function evaluateHoldOfferForRider(
  riderId: string,
  nowOverrideMs?: number,
): Promise<HoldOfferEvaluation> {
  try {
    if (!(await isAutomaticBatchingEnabled())) {
      return { eligible: false, offer: null, reason: 'batching_disabled' };
    }

    const { data: riderRow, error: riderErr } = await supabaseAdmin
      .from('riders')
      .select(
        'is_online, is_active, outstanding_penalty_debt, order_returns(id, status, created_at), current_location, location_updated_at',
      )
      .eq('id', riderId)
      .single();
    if (riderErr || !riderRow) {
      return { eligible: false, offer: null, reason: 'rider_not_found' };
    }
    const rider = riderRow as unknown as RiderRow;
    if (rider.is_online === false) {
      return { eligible: false, offer: null, reason: 'rider_offline' };
    }
    if (
      resolveRiderProfileLock({
        outstandingPenaltyDebt: rider.outstanding_penalty_debt ?? 0,
        returns: rider.order_returns,
      }).locked
    ) {
      return { eligible: false, offer: null, reason: 'rider_locked' };
    }

    const { data: activeRows, error: activeErr } = await supabaseAdmin
      .from('orders')
      .select(ORDER_COLUMNS)
      .eq('rider_id', riderId)
      .not('order_status', 'in', '("delivered","cancelled")')
      .limit(2);
    if (activeErr) {
      return { eligible: false, offer: null, reason: 'active_fetch_failed' };
    }
    const active = (activeRows as unknown as SecondOrderOrderRow[] | null) || [];
    if (active.length !== 1) {
      return { eligible: false, offer: null, reason: 'not_single_active' };
    }
    const activeRow = active[0];

    const nowMs = nowOverrideMs ?? (await getDbNow()).getTime();
    const riderLocation = toRiderLocationSnapshot(rider.current_location, rider.location_updated_at);
    const restaurant = getRestoCoordinates();
    if (!isRiderAtRestaurantForHold({ active: activeRow, riderLocation, restaurant, nowMs })) {
      return { eligible: false, offer: null, reason: 'not_at_restaurant' };
    }
    if (activeRow.batch_id && !(await isInvalidPrePickupBatch(activeRow.batch_id))) {
      return { eligible: false, offer: null, reason: 'already_batched' };
    }

    if (!activeRow.restaurant_id) {
      return { eligible: false, offer: null, reason: 'restaurant_mismatch' };
    }
    const { data: candidateRaw, error: candErr } = await supabaseAdmin
      .from('orders')
      .select(ORDER_COLUMNS)
      .is('rider_id', null)
      .is('rapido_booked_at', null)
      .is('pickup_issue_at', null)
      .eq('restaurant_id', activeRow.restaurant_id)
      .in('order_status', ['preparing', 'ready'])
      .order('created_at', { ascending: true });
    if (candErr) {
      return { eligible: false, offer: null, reason: 'candidate_fetch_failed' };
    }
    const candidates = ((candidateRaw as unknown as SecondOrderOrderRow[] | null) || []).filter(
      (c) => c.lat != null && c.lng != null,
    );

    const { data: pickupRows } = await supabaseAdmin
      .from('order_pickup_codes')
      .select('order_id, closed_at')
      .in('order_id', [activeRow.id, ...candidates.map((c) => c.id)]);
    const closedCodes = closedPickupCodeIds(pickupRows as unknown as ClosedPickupCodeRow[] | null);

    const opts = { allowBatched: true, holdMode: true, nowMs };
    if (!isActiveOrderEligibleForSecondOrder(activeRow, closedCodes, opts)) {
      return { eligible: false, offer: null, reason: 'active_ineligible' };
    }
    const { data: rejectionsData } = await (supabaseAdmin as unknown as {
      from: (t: string) => {
        select: (cols: string) => {
          eq: (c: string, v: string) => Promise<{ data: RiderOfferRejectionRow[] | null; error: unknown }>;
        };
      };
    })
      .from('rider_offer_rejections')
      .select('order_id, rejected_at')
      .eq('rider_id', riderId);
    const rejections = (rejectionsData as unknown as RiderOfferRejectionRow[] | null) || [];
    const tripStartIso = activeTripStartIso(activeRow);
    const eligibleCandidates = candidates.filter(
      (c) =>
        isCandidateOrderEligibleForSecondOrder(c, activeRow.restaurant_id, closedCodes, opts) &&
        !isCandidateRejectedForCurrentTrip(rejections, c.id, tripStartIso),
    );
    if (eligibleCandidates.length === 0) {
      return { eligible: false, offer: null, reason: 'no_candidate' };
    }

    const payoutConfig = await getRiderPayoutConfig();
    const offer = selectBestSecondOrderOffer({
      activeOrder: toOrderSnapshot(activeRow),
      candidateOrders: eligibleCandidates.map(toOrderSnapshot),
      riderLocation,
      restaurant,
      nowMs,
      payoutConfig,
      resolveLeg: resolveCachedOrEstimatedLeg,
      holdMode: true,
    });
    if (!offer) {
      return { eligible: false, offer: null, reason: 'no_compatible_offer' };
    }
    return { eligible: true, offer };
  } catch (err) {
    logger.error('[batchHoldAlerts] evaluateHoldOfferForRider failed:', err);
    return { eligible: false, offer: null, reason: 'evaluation_failed' };
  }
}

export interface HoldAlertResult {
  alertSent: boolean;
  eligible: boolean;
  deduped: boolean;
  reason?: string;
}

/**
 * Sends one targeted push to the rider's registered subscriptions when a hold
 * offer qualifies, deduped per (rider, active order, candidate order).
 */
export async function alertRiderOnHoldOffer(
  riderId: string,
  trigger: 'arrival' | 'scheduled',
): Promise<HoldAlertResult> {
  try {
    const evaluation = await evaluateHoldOfferForRider(riderId);
    if (!evaluation.eligible || !evaluation.offer) {
      return {
        alertSent: false,
        eligible: false,
        deduped: false,
        reason: evaluation.reason,
      };
    }
    const offer = evaluation.offer;
    const existing = await supabaseAdmin
      .from('batch_hold_offer_alerts')
      .select('rider_id')
      .eq('rider_id', riderId)
      .eq('active_order_id', offer.activeOrderId)
      .eq('candidate_order_id', offer.candidateOrderId)
      .maybeSingle();
    if (existing.data) {
      return { alertSent: false, eligible: true, deduped: true };
    }
    const { error: insertErr } = await supabaseAdmin
      .from('batch_hold_offer_alerts')
      .insert({
        rider_id: riderId,
        active_order_id: offer.activeOrderId,
        candidate_order_id: offer.candidateOrderId,
      });
    let dedupeInserted = false;
    if (insertErr) {
      if ((insertErr as { code?: string }).code === '23505') {
        return { alertSent: false, eligible: true, deduped: true };
      }
      logger.warn('[batchHoldAlerts] alert dedupe insert failed:', insertErr);
    } else {
      dedupeInserted = true;
    }
    const alertSent = await notifyRiderOfHoldOffer(riderId, offer);
    if (!alertSent && dedupeInserted) {
      const { error: deleteErr } = await supabaseAdmin
        .from('batch_hold_offer_alerts')
        .delete()
        .eq('rider_id', riderId)
        .eq('active_order_id', offer.activeOrderId)
        .eq('candidate_order_id', offer.candidateOrderId);
      if (deleteErr) {
        logger.warn('[batchHoldAlerts] alert dedupe release failed:', deleteErr);
      }
    }
    logger.log('[batchHoldAlerts] hold offer alert', {
      riderId,
      activeOrderId: offer.activeOrderId,
      candidateOrderId: offer.candidateOrderId,
      trigger,
      alertSent,
    });
    return { alertSent, eligible: true, deduped: false };
  } catch (err) {
    logger.error('[batchHoldAlerts] alertRiderOnHoldOffer failed:', err);
    return { alertSent: false, eligible: false, deduped: false, reason: 'error' };
  }
}

export interface HoldEligibilitySweepSummary {
  expiredResolved: number;
  ridersChecked: number;
  eligible: number;
  alertsSent: number;
  deduped: number;
  errors: number;
}

/**
 * Periodic server-side eligibility check: resolves expired holds, then finds
 * arrived riders whose active parcel/pair now qualifies and fires the targeted
 * alert. Never creates offers, holds, or assignments.
 */
export async function runBatchHoldEligibilitySweep(): Promise<HoldEligibilitySweepSummary> {
  const summary: HoldEligibilitySweepSummary = {
    expiredResolved: 0,
    ridersChecked: 0,
    eligible: 0,
    alertsSent: 0,
    deduped: 0,
    errors: 0,
  };

  try {
    const { data: resolved, error: resolveErr } = await supabaseAdmin.rpc(
      'resolve_expired_batch_holds',
      { p_limit: 200 },
    );
    if (resolveErr) {
      logger.warn('[batchHoldAlerts] resolve_expired_batch_holds failed:', resolveErr);
    } else if (typeof resolved === 'number') {
      summary.expiredResolved = resolved;
    }
  } catch (err) {
    logger.warn('[batchHoldAlerts] resolve_expired_batch_holds unexpected error:', err);
  }

  try {
    const { data: rows, error } = await supabaseAdmin
      .from('orders')
      .select('rider_id, restaurant_arrived_at, batching_suppressed_at, order_status, pickup_otp_verified_at, rider_started_at')
      .not('rider_id', 'is', null)
      .not('restaurant_arrived_at', 'is', null)
      .is('batching_suppressed_at', null)
      .is('pickup_otp_verified_at', null)
      .is('rider_started_at', null)
      .in('order_status', ['preparing', 'ready'])
      .limit(200);
    if (error) {
      logger.warn('[batchHoldAlerts] arrived active orders query failed:', error);
      summary.errors += 1;
      return summary;
    }
    const riderIds = Array.from(
      new Set(
        ((rows || []) as { rider_id?: string | null }[])
          .map((r) => r.rider_id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    );
    for (const riderId of riderIds) {
      summary.ridersChecked += 1;
      const result = await alertRiderOnHoldOffer(riderId, 'scheduled');
      if (result.eligible) summary.eligible += 1;
      if (result.alertSent) summary.alertsSent += 1;
      if (result.deduped) summary.deduped += 1;
      if (result.reason === 'error' || result.reason === 'evaluation_failed') summary.errors += 1;
    }
  } catch (err) {
    logger.error('[batchHoldAlerts] sweep failed:', err);
    summary.errors += 1;
  }

  return summary;
}

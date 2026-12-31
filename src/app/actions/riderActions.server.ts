'use server';

import bcrypt from 'bcryptjs';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { rateLimit } from '@/lib/rateLimit';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { verifyRiderToken, signRiderSession, refreshRiderToken as _refreshRiderToken } from '@/lib/auth';

import {
  DEFAULT_PEAK_PAY_AMOUNT,
  DEFAULT_RETURN_PAY_PER_KM,
  calculateTripPayout,
} from '@/lib/riderPayout';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import { getRestoCoordinates, isValidUUID, isValidLatLng } from '@/lib/validation';
import { logger } from '@/lib/logger';
import { estimateRoadRoute, haversineKm } from '@/lib/batch';
import {
  evaluateAutomaticBatch,
  isRiderLocationFresh,
  resolveCachedOrEstimatedLeg,
  selectBestSecondOrderOffer,
  type AutomaticBatchPayout,
  type SecondOrderOffer,
} from '@/lib/automaticBatch';
import {
  activeTripStartIso,
  closedPickupCodeIds,
  isActiveOrderEligibleForSecondOrder,
  isCandidateOrderEligibleForSecondOrder,
  isCandidateRejectedForCurrentTrip,
  isValidSecondOrderOfferPayload,
  secondOrderOfferDeadlinesEqual,
  secondOrderOfferQuoteMatches,
  secondOrderOfferRouteEqual,
  toNumberOrNull,
  toOrderSnapshot,
  toRiderLocationSnapshot,
  type ClosedPickupCodeRow,
  type RiderOfferRejectionRow,
  type SecondOrderOrderRow,
} from '@/lib/secondOrderOffer';
import { isOrderStale } from '@/lib/orderStaleness';
import { isAutomaticBatchingEnabled } from '@/lib/batchingConfig';
import {
  BATCH_HOLD_REFUSAL_MESSAGES,
  isRiderAtRestaurantForHold,
  holdRefusalMessage,
} from '@/lib/restaurantBatchHolds';
import { alertRiderOnHoldOffer } from '@/lib/batchHoldAlerts';
import {
  isInvalidPrePickupBatch,
  payoutSnapshotArgs,
  soloMetrics,
  soloMetricsForInvalidPrePickupBatch,
  survivorSnapshotArgs,
  type BatchMember,
  type InvalidPrePickupBatchPayload,
} from '@/lib/batchDissolution';
import { recordRiderLocation } from '@/lib/riderLocationWrite';
import { pickupOtpMatches } from '@/lib/pickupOtp';
import { DELIVERY_CODE_LENGTH, hashDeliveryCode, isStoredDeliveryCodeFormat } from '@/lib/deliveryCode';
import {
  PICKUP_CODE_LENGTH,
  PICKUP_CODE_MAX_ATTEMPTS,
  PICKUP_CODE_LOCKOUT_SECONDS,
  isPickupCodeFormat,
} from '@/lib/pickupCode';
import { ensureOrderRoutePolyline } from '@/lib/orderRoute';
import { withTimeout } from '@/lib/withTimeout';
import { resolveRiderProfileLock, RIDER_PROFILE_LOCK_ERROR } from '@/lib/cancellation';
import { round2 } from '@/lib/billMath';
import {
  RIDER_ACTIVE_ORDER_COLUMNS,
  RIDER_DB_TIMEOUT_MS,
  computeRiderStats,
  fetchActiveOrders,
  fetchPendingReturns,
  readRiderDashboardData,
  sanitizeRiderActiveOrder,
  type RiderDashboardData,
  type RiderPendingReturn,
} from '@/lib/riderDashboardRead';
import { readRider24HHistory } from '@/lib/riderHistoryRead';
import {
  readRiderEarningsHistory,
  type ActivityOrder,
  type EarningsBucket,
  type EarningsDay,
  type EarningsWeek,
  type PenaltyItem,
  type RiderEarningsResponse,
  type RiderEarningsSettlement,
  type RiderEarningsSummary,
} from '@/lib/riderEarningsRead';
import type { OrderRecord } from '@/types/orders';

export type {
  ActivityOrder,
  EarningsBucket,
  EarningsDay,
  EarningsWeek,
  PenaltyItem,
  RiderEarningsResponse,
  RiderEarningsSettlement,
  RiderEarningsSummary,
  RiderPendingReturn,
};

const OFFER_REJECT_COOLDOWN_SECONDS = 40;

// VC-5.2: a delivery is only payable when the rider is physically at the
// delivery address (self-reported GPS is corroborated by the velocity cap in
// VC-5.3) and the pickup code was verified at handover.
const DELIVERY_ARRIVAL_TOLERANCE_KM = 0.2;

// A stored fix is only delivery proof if it is recent. Background tracking
// writes every 10 s; 60 s tolerates a few missed writes while rejecting a
// GPS-denied fallback to an old fix. Owner override is the audited escape hatch.
const DELIVERY_LOCATION_MAX_AGE_MS = 60_000;


/**
 * Ticket 11: lock gate evaluated from the single rider fetch (with embedded
 * `order_returns(id, status, created_at)` and `outstanding_penalty_debt`).
 */
function isRiderLockedForOffers(rider: unknown): boolean {
  const r = rider as {
    outstanding_penalty_debt?: number | null;
    order_returns?: { status?: string | null; created_at?: string | null }[] | null;
  } | null;
  return resolveRiderProfileLock({
    outstandingPenaltyDebt: r?.outstanding_penalty_debt,
    returns: r?.order_returns,
  }).locked;
}

/**
 * Authoritative DB clock for location freshness and rejection/trip-start
 * consistency. Falls back to the app clock when db_now() is unavailable.
 */
async function getDbNow(): Promise<Date> {
  try {
    const { data, error } = await supabaseAdmin.rpc('db_now');
    if (error) {
      logger.warn('db_now() unavailable, falling back to app clock:', error.message);
      return new Date();
    }
    if (typeof data === 'string') {
      const ms = Date.parse(data);
      if (Number.isFinite(ms)) return new Date(ms);
    }
  } catch (err) {
    logger.warn('db_now() call failed, falling back to app clock:', err);
  }
  return new Date();
}

/** Part C: pending return legs assigned to the rider (for the return UI). */
export async function getRiderPendingReturns(
  sessionToken: string
): Promise<RiderPendingReturn[]> {
  const session = await verifyRiderToken(sessionToken);
  if (!session.success || !session.session?.id) return [];
  try {
    return await fetchPendingReturns(session.session.id);
  } catch (err) {
    logger.error('[RiderActions] getRiderPendingReturns fallback:', err);
    return [];
  }
}

export async function getRiderByPhone(sessionToken: string, phone: string) {
  const session = await verifyRiderToken(sessionToken);
  if (!session.success || !session.session || session.session.phone !== phone) {
    return null;
  }
  const { data, error } = await supabaseAdmin
    .from('riders')
    .select('id, name, phone, is_active, vehicle_number, total_deliveries, total_earnings, is_online, current_location')
    .eq('phone', phone)
    .single();
  if (error) return null;
  return data;
}

export async function loginRider(phone: string, password: string) {
  try {
    const cleanPhone = phone.trim();
    const cleanPassword = password.trim();

    const { data: rider, error } = await supabaseAdmin
      .from('riders')
      .select('*')
      .eq('phone', cleanPhone)
      .single();

    if (error || !rider) {
      return { success: false, error: 'Invalid phone or password' };
    }

    if (rider.is_active === false) {
      return { success: false, error: 'Rider account is deactivated' };
    }

    if (!rider.password_hash) {
      return { success: false, error: 'Invalid phone or password' };
    }

    const valid = await bcrypt.compare(cleanPassword, rider.password_hash);
    if (!valid) {
      return { success: false, error: 'Invalid phone or password' };
    }

    const token = await signRiderSession({
      id: rider.id,
      name: rider.name || '',
      phone: rider.phone || '',
    }, rider.token_version ?? 0);

    // BUG-011 (c): the JWT lives ONLY in an httpOnly cookie — never
    // localStorage. The client keeps the token in memory for the Bearer
    // actions; the cookie is the persistence + rehydration source.
    (await cookies()).set('rider_session', token, {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: 'lax',
      path: '/',
      maxAge: 7 * 24 * 3600,
    });

    const safeRider = { ...rider } as Record<string, unknown>;
    delete safeRider.password_hash;
    return { success: true, rider: safeRider, token };
  } catch (err) {
    logger.error('Error logging in rider:', err);
    return { success: false, error: 'Invalid phone or password' };
  }
}

export async function logoutRider(riderId: string, sessionToken?: string) {
  // BUG-011: logout must invalidate server-side — bump the token epoch so any
  // outstanding 7-day JWT stops verifying immediately.
  if (!isValidUUID(riderId)) return { success: false, error: 'Invalid rider ID' };
  // BUG-035: authenticate before bumping the epoch. The httpOnly cookie is the
  // persistence source; callers may also pass the in-memory Bearer token.
  const token = sessionToken ?? (await cookies()).get('rider_session')?.value ?? '';
  const session = await verifyRiderToken(token);
  if (!session.success || !session.session || session.session.id !== riderId) {
    return { success: false, error: 'Unauthorized' };
  }
  const { error } = await supabaseAdmin
    .from('riders')
    .update({ token_version: Math.floor(Date.now() / 1000), is_online: false })
    .eq('id', riderId);
  if (error) {
    logger.error('Failed to bump token_version on logout:', error);
    return { success: false, error: error.message };
  }

  // BUG-011 (c): clear the httpOnly cookie session.
  (await cookies()).set('rider_session', '', {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 0,
  });

  return { success: true };
}

/**
 * BUG-011 (c): rehydrate the rider session from the httpOnly cookie.
 * Returns the rider profile + in-memory Bearer token (for the token-based
 * rider actions); never reads or writes localStorage. Fails closed when the
 * cookie is missing, stale (epoch bumped by reset/deactivate/logout), or the
 * rider was deactivated.
 */
export async function getRiderSession(): Promise<{
  success: boolean;
  rider?: { id: string; name: string; phone: string; is_online: boolean };
  token?: string;
  error?: string;
}> {
  const cookieStore = await cookies();
  const token = cookieStore.get('rider_session')?.value ?? '';
  const session = await verifyRiderToken(token);
  if (!session.success || !session.session) {
    return { success: false, error: session.error || 'Unauthorized' };
  }

  const { data: presence } = await supabaseAdmin
    .from('riders')
    .select('is_online')
    .eq('id', session.session.id)
    .maybeSingle();

  return {
    success: true,
    rider: {
      ...session.session,
      is_online: (presence as { is_online?: boolean | null } | null)?.is_online === true,
    },
    token,
  };
}

/**
 * Silently re-sign the rider JWT for another 7 days and persist it back into
 * the httpOnly cookie (sliding window — a rider active once a week is never
 * logged out). Returns the new token on success, null on failure (caller
 * should redirect to login).
 */
export async function refreshRiderSessionToken(oldToken: string): Promise<{ success: boolean; token?: string }> {
  const newToken = await _refreshRiderToken(oldToken);
  if (!newToken) return { success: false };

  // BUG-011 (c): write the re-minted token back so the httpOnly cookie is the
  // sliding persistence source — the in-memory Bearer token alone would leave
  // the cookie on its original 7-day clock and log the rider out.
  (await cookies()).set('rider_session', newToken, {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax',
    path: '/',
    maxAge: 7 * 24 * 3600,
  });

  return { success: true, token: newToken };
}


export async function acceptOrder(sessionToken: string, orderId: string, riderId: string) {
  if (!isValidUUID(orderId) || !isValidUUID(riderId)) {
    return { success: false, error: 'Invalid order or rider ID' };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success) return { success: false, error: session.error };
  if (!session.session || session.session.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match' };
  }

  // Early race condition check: fetch order first to verify rider_id is null and not booked for Rapido
  const { data: existingOrder, error: existingError } = await supabaseAdmin
    .from('orders')
    .select('rider_id, rapido_booked_at, pickup_issue_at')
    .eq('id', orderId)
    .single();

  if (existingError || !existingOrder) {
    return { success: false, error: 'Order not found' };
  }
  if (
    existingOrder.rider_id !== null ||
    (existingOrder as { rapido_booked_at?: string | null }).rapido_booked_at != null
  ) {
    return { success: false, error: 'Order already taken or no longer available' };
  }
  if ((existingOrder as { pickup_issue_at?: string | null }).pickup_issue_at != null) {
    return {
      success: false,
      error: 'Order has a pickup issue and is awaiting restaurant readiness confirmation',
    };
  }

  let distanceKm: number | null = null;
  let durationSeconds: number | null = null;
  let earning: number | null = null;
  let basePay: number | null = null;
  let returnPay: number | null = null;

  const payoutConfig = await getRiderPayoutConfig();

  const { data: order, error: orderError } = await supabaseAdmin
    .from('orders')
    .select('distance_km, duration_seconds, lat, lng, prep_deadline, created_at, rider_earning, rider_peak_pay')
    .eq('id', orderId)
    .single();

  if (orderError || !order) {
    // F22: a transient fetch failure must not proceed to the destructive
    // update with nulls — fail the accept so the rider retries.
    logger.warn(`[acceptOrder] Order fetch failed for ${orderId}:`, orderError);
    return { success: false, error: 'Order temporarily unavailable. Try again.' };
  }

  if (isOrderStale(order)) {
    return { success: false, error: 'Order is stale and can no longer be accepted' };
  }

  // The delivery charge is frozen on the order at creation (issue #68). Pay the
  // stored earning even when route fields are missing and we fall back to an estimate.
  if (order.rider_earning != null) {
    earning = Number(order.rider_earning);
  }

  const computeSoloPayout = (km: number) => {
    const rawPeak = order.rider_peak_pay == null ? null : Number(order.rider_peak_pay);
    return calculateTripPayout(km, payoutConfig, {
      placedAt: order.created_at ?? undefined,
      ...(rawPeak === null
        ? {}
        : { frozenPeakPay: Number.isFinite(rawPeak) && rawPeak >= 0 ? rawPeak : 0 }),
    });
  };

  if (order.distance_km != null && order.duration_seconds != null) {
    distanceKm = order.distance_km;
    durationSeconds = order.duration_seconds;
    if (earning === null) {
      const payout = computeSoloPayout(distanceKm);
      earning = payout.total;
      basePay = payout.basePay;
      returnPay = payout.returnPay;
    }
  } else if (order.lat != null && order.lng != null) {
    // BUG-060: estimate, never a blocking Google call.
    const { lat: restoLat, lng: restoLng } = getRestoCoordinates();
    const est = estimateRoadRoute({ lat: restoLat, lng: restoLng }, { lat: order.lat, lng: order.lng });
    distanceKm = est.distanceKm;
    durationSeconds = est.durationSeconds;
    if (earning === null) {
      const payout = computeSoloPayout(distanceKm);
      earning = payout.total;
      basePay = payout.basePay;
      returnPay = payout.returnPay;
    }
  }

  if (earning === null) {
    // P18: no stored route, no coordinates and no prior payout means the
    // earning cannot be derived. Do not invent a flat ₹41 — refuse the accept
    // so dispatch can fix the order instead of silently mispaying the rider.
    return { success: false, error: 'Delivery route unavailable — ask the owner to re-dispatch this order' };
  }

  const { data: rider } = await supabaseAdmin
    .from('riders')
    .select('phone, is_online, outstanding_penalty_debt, order_returns(id, status, created_at)')
    .eq('id', riderId)
    .single();

  if (rider?.is_online === false) {
    return { success: false, error: 'Rider is offline' };
  }

  // Ticket 11: refuse new accepts when penalty debt > 0 or a pending return exceeded SLA.
  if (isRiderLockedForOffers(rider)) {
    return { success: false, error: RIDER_PROFILE_LOCK_ERROR };
  }

  // Solo-only FCFS: enforce the 2-active-order cap. No batch creation here —
  // ready-only batching is automatic (spec #208). See batch_todo.md §9.3.
  const { data: activeOrders } = await supabaseAdmin
    .from('orders')
    .select('id, lat, lng, distance_km, duration_seconds, prep_deadline, order_status')
    .eq('rider_id', riderId)
    .not('order_status', 'in', '("delivered","cancelled")');

  const activeCount = activeOrders?.length || 0;

  if (activeCount >= 2) {
    return { success: false, error: 'Rider already has 2 active orders. Complete one first.' };
  }

  if (activeCount === 1) {
    // Ready-only automatic batching accepts the second order only through the
    // explicit second-order offer contract; solo accept never batches or
    // silently accepts a second active order.
    return {
      success: false,
      error: 'Complete your active order first.',
    };
  }

  const updateData: {
    rider_id: string;
    rider_accepted_at: string;
    rider_phone: string | null;
    distance_km?: number;
    duration_seconds?: number;
    rider_earning?: number;
    rider_base_pay?: number;
    rider_return_pay?: number;
  } = {
    rider_id: riderId,
    rider_accepted_at: (await getDbNow()).toISOString(),
    rider_phone: rider?.phone || null,
  };

  if (distanceKm != null && durationSeconds != null) {
    // F22: only publish computed route truth; never null-out stored values.
    // duration_seconds is INTEGER in orders — haversine estimates are floats,
    // so round here or PostgREST rejects the cast ("invalid input syntax").
    updateData.distance_km = distanceKm;
    updateData.duration_seconds = Math.round(durationSeconds);
    updateData.rider_earning = earning;
  } else {
    // No computable distance: preserve the prior earning resolved above.
    updateData.rider_earning = earning;
  }
  if (basePay !== null && returnPay !== null) {
    updateData.rider_base_pay = basePay;
    updateData.rider_return_pay = returnPay;
  }

  // Final FCFS update with double-gate
  const { data: updatedRows, error } = await supabaseAdmin
    .from('orders')
    .update(updateData)
    .eq('id', orderId)
    .is('rider_id', null)
    .is('rapido_booked_at', null)
    .is('pickup_issue_at', null)
    .in('order_status', ['preparing', 'ready'])
    .select();

  if (error) return { success: false, error: error.message };
  if (!updatedRows || updatedRows.length === 0) {
    return { success: false, error: 'Order already taken or no longer available' };
  }

  revalidatePath('/admin/orders');
  revalidatePath('/admin/reports');
  revalidatePath(`/track/order/${orderId}`);
  return { success: true, distanceKm, durationSeconds, earning, error: undefined };
}

export async function startRiding(sessionToken: string, orderId: string, riderId: string, _latitude?: number, _longitude?: number) {
  if (!isValidUUID(orderId) || !isValidUUID(riderId)) {
    return { success: false, error: 'Invalid order or rider ID' };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success) return { success: false, error: session.error };
  if (!session.session || session.session.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match' };
  }

  const { data: order } = await supabaseAdmin
    .from('orders')
    .select('rider_id, order_status')
    .eq('id', orderId)
    .single();

  if (order?.rider_id !== riderId) {
    return { success: false, error: 'Not your order' };
  }
  if (order?.order_status === 'out_for_delivery') {
    return { success: true };
  }

  // Out for delivery is reached when owner dispatches.
  return {
    success: false,
    error: 'Enter the pickup code shown at the restaurant to start delivery.',
  };
}

export interface PickupIssueReportResult {
  success: boolean;
  data?: {
    releasedOrderId: string;
    survivorOrderId: string | null;
    batchDeleted: boolean;
    reason: string;
  };
  error?: string;
  refresh?: boolean;
}

interface ReportPickupIssueRpcRow {
  ok: boolean;
  reason: string;
  released_order_id: string | null;
  survivor_order_id: string | null;
  batch_deleted: boolean;
}

interface PickupIssueBatchMember extends BatchMember {
  pickup_otp_verified_at?: string | null;
  rider_started_at?: string | null;
}

const PICKUP_ISSUE_REFUSAL_MESSAGES: Record<string, string> = {
  hold_active: BATCH_HOLD_REFUSAL_MESSAGES.hold_active,
  not_found: 'Order not found. Refresh for the latest state.',
  not_assigned: 'This order is no longer assigned to you. Refresh for the latest state.',
  already_collected: 'This order is already collected or out for delivery. Refresh for the latest state.',
  pickup_started: 'Pickup has already started for this trip. Refresh for the latest state.',
  invalid_state: 'This order is not ready to report a pickup issue. Refresh for the latest state.',
  conflict: 'The trip state changed. Refresh for the latest state.',
  stale_offer: 'Trip pricing or state changed. Refresh for the latest state.',
  invalid_payout: 'Could not restore the other stop payout. Refresh and try again.',
  invalid_request: 'Invalid pickup issue request.',
};

export async function reportPickupIssue(
  sessionToken: string,
  orderId: string,
  riderId: string,
): Promise<PickupIssueReportResult> {
  if (!isValidUUID(orderId) || !isValidUUID(riderId)) {
    return { success: false, error: 'Invalid order or rider ID' };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success) {
    return { success: false, error: session.error ?? 'Unauthorized' };
  }
  if (!session.session || session.session.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match' };
  }

  const orderLimit = rateLimit(`pickup_issue_order_${orderId}`, 10);
  const riderLimit = rateLimit(`pickup_issue_rider_${riderId}`, 10);
  if (!orderLimit.allowed || !riderLimit.allowed) {
    return { success: false, error: 'Too many attempts. Try again shortly.' };
  }

  try {
    const { data: orderData, error: orderErr } = await supabaseAdmin
      .from('orders')
      .select('id, rider_id, order_status, batch_id, pickup_issue_at, pickup_otp_verified_at, rider_started_at')
      .eq('id', orderId)
      .maybeSingle();

    if (orderData?.batch_id) {
      const holdNowIso = (await getDbNow()).toISOString();
      const { data: liveHold } = await supabaseAdmin
        .from('batch_holds')
        .select('expires_at, outcome')
        .eq('batch_id', orderData.batch_id)
        .is('outcome', null)
        .gt('expires_at', holdNowIso)
        .maybeSingle();
      if (liveHold) {
        return {
          success: false,
          error: BATCH_HOLD_REFUSAL_MESSAGES.hold_active,
          refresh: true,
        };
      }
    }

    if (orderErr) {
      logger.error('[reportPickupIssue] order fetch failed:', orderErr);
      return {
        success: false,
        error: 'Could not report pickup issue. Refresh for the latest state.',
        refresh: true,
      };
    }
    if (!orderData) {
      return {
        success: false,
        error: 'Order not found. Refresh for the latest state.',
        refresh: true,
      };
    }
    if (orderData.rider_id !== riderId) {
      return {
        success: false,
        error: 'This order is no longer assigned to you. Refresh for the latest state.',
        refresh: true,
      };
    }

    const heldReadyUncollected =
      orderData.order_status === 'ready' &&
      orderData.pickup_otp_verified_at == null &&
      orderData.rider_started_at == null &&
      orderData.pickup_issue_at == null;

    let survivorSolo: Awaited<ReturnType<typeof soloMetrics>> | null = null;
    let survivorSnapshot = survivorSnapshotArgs(null);
    let payoutSnapshot = payoutSnapshotArgs(null);
    if (orderData.batch_id && heldReadyUncollected) {
      const { data: memberData, error: memberErr } = await supabaseAdmin
        .from('orders')
        .select('id, order_status, distance_km, duration_seconds, lat, lng, prep_deadline, eta_minutes, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay, pickup_otp_verified_at, rider_started_at')
        .eq('batch_id', orderData.batch_id);

      if (memberErr) {
        logger.error('[reportPickupIssue] batch member fetch failed:', memberErr);
        return {
          success: false,
          error: 'Could not verify the trip. Refresh for the latest state.',
          refresh: true,
        };
      }

      const members = (Array.isArray(memberData) ? memberData : []) as unknown as PickupIssueBatchMember[];
      const isCollectedMember = (m: PickupIssueBatchMember) =>
        m.order_status === 'out_for_delivery' && m.pickup_otp_verified_at != null;
      const activeMembers = members.filter((m) => m.order_status !== 'cancelled');
      const siblings = activeMembers.filter((m) => m.id !== orderId);
      const collectedSiblings = siblings.filter(isCollectedMember);
      const nonCollectedActive = activeMembers.filter((m) => !isCollectedMember(m));
      const hasUncertainProgress = nonCollectedActive.some(
        (m) =>
          m.order_status === 'out_for_delivery' ||
          m.order_status === 'delivered' ||
          m.pickup_otp_verified_at != null ||
          m.rider_started_at != null,
      );

      let candidateSurvivor: PickupIssueBatchMember | null = null;
      if (!hasUncertainProgress) {
        if (collectedSiblings.length === 1 && siblings.length === 1) {
          // Post-pickup separation: the collected parcel survives as solo.
          candidateSurvivor = collectedSiblings[0];
        } else if (collectedSiblings.length === 0) {
          // Pre-pickup separation: the available sibling survives as solo.
          candidateSurvivor =
            siblings.find((m) => m.order_status !== 'out_for_delivery' && m.order_status !== 'delivered') ??
            null;
        }
      }

      if (candidateSurvivor) {
        const { data: codeData, error: codeErr } = await supabaseAdmin
          .from('order_pickup_codes')
          .select('order_id, closed_at')
          .in('order_id', nonCollectedActive.map((m) => m.id));
        if (codeErr) {
          logger.error('[reportPickupIssue] pickup code fetch failed:', codeErr);
          return {
            success: false,
            error: 'Could not verify pickup state. Refresh for the latest state.',
            refresh: true,
          };
        }
        const anyClosedCode = (Array.isArray(codeData) ? codeData : []).some(
          (row) => (row as { closed_at?: string | null }).closed_at != null,
        );
        // A closed pickup code on a non-collected parcel means pickup progress
        // is uncertain/in progress; let the atomic RPC refuse without paying
        // for a fresh solo route. A collected survivor's closed code is expected.
        if (!anyClosedCode) {
          const payoutConfig = await getRiderPayoutConfig();
          survivorSolo = await soloMetrics(candidateSurvivor, payoutConfig);
          survivorSnapshot = survivorSnapshotArgs(candidateSurvivor);
          payoutSnapshot = payoutSnapshotArgs(payoutConfig);
        }
      }
    }

    const { data: rpcData, error: rpcError } = await supabaseAdmin.rpc('report_pickup_issue_v2', {
      p_order_id: orderId,
      p_rider_id: riderId,
      p_survivor_earning: survivorSolo?.earning ?? null,
      p_survivor_base_pay: survivorSolo?.basePay ?? null,
      p_survivor_return_pay: survivorSolo?.returnPay ?? null,
      p_survivor_duration_seconds: survivorSolo?.durationSeconds ?? null,
      p_survivor_eta_minutes: survivorSolo?.etaMinutes ?? null,
      ...survivorSnapshot,
      ...payoutSnapshot,
    });

    if (rpcError) {
      logger.error('[reportPickupIssue] RPC failed:', rpcError);
      return {
        success: false,
        error: 'Could not report pickup issue. Refresh for the latest state.',
        refresh: true,
      };
    }

    const rows = (
      Array.isArray(rpcData) ? rpcData : rpcData ? [rpcData] : []
    ) as unknown as ReportPickupIssueRpcRow[];
    const row = rows[0];
    if (!row) {
      return {
        success: false,
        error: 'Could not report pickup issue. Please try again.',
        refresh: true,
      };
    }
    if (!row.ok) {
      return {
        success: false,
        error:
          PICKUP_ISSUE_REFUSAL_MESSAGES[row.reason] ??
          'This order can no longer be reported. Refresh for the latest state.',
        refresh: true,
      };
    }

    revalidatePath('/rider/dashboard');
    revalidatePath('/admin/orders');
    revalidatePath('/admin/reports');
    revalidatePath(`/track/order/${orderId}`);
    if (row.survivor_order_id) {
      revalidatePath(`/track/order/${row.survivor_order_id}`);
    }

    return {
      success: true,
      data: {
        releasedOrderId: row.released_order_id ?? orderId,
        survivorOrderId: row.survivor_order_id,
        batchDeleted: row.batch_deleted,
        reason: row.reason,
      },
    };
  } catch (err) {
    logger.error('[reportPickupIssue] unexpected error:', err);
    return {
      success: false,
      error: 'Could not report pickup issue. Refresh for the latest state.',
      refresh: true,
    };
  }
}

export async function verifyRiderPickupCode(
  sessionToken: string,
  orderId: string,
  riderId: string,
  code: string,
) {
  if (!isValidUUID(orderId) || !isValidUUID(riderId)) {
    return { success: false, error: 'Invalid order or rider ID' };
  }

  const normalized = code.trim();
  if (!isPickupCodeFormat(normalized)) {
    return { success: false, error: `Enter the ${PICKUP_CODE_LENGTH}-digit pickup code` };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success) return { success: false, error: session.error };
  if (!session.session || session.session.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match' };
  }

  const orderLimit = rateLimit(`pickup_code_order_${orderId}`, 10);
  const riderLimit = rateLimit(`pickup_code_rider_${riderId}`, 10);
  if (!orderLimit.allowed || !riderLimit.allowed) {
    return { success: false, error: 'Too many attempts. Try again shortly.' };
  }

  try {
    const { data: order, error: orderErr } = await supabaseAdmin
      .from('orders')
      .select('id, rider_id, order_status, batch_id, pickup_otp_verified_at')
      .eq('id', orderId)
      .single();

    if (orderErr || !order) return { success: false, error: 'Order not found' };
    if (order.rider_id !== riderId) return { success: false, error: 'Not your order' };

    if (order.batch_id) {
      const holdNowIso = (await getDbNow()).toISOString();
      const { data: liveHold } = await supabaseAdmin
        .from('batch_holds')
        .select('expires_at, outcome')
        .eq('batch_id', order.batch_id)
        .is('outcome', null)
        .gt('expires_at', holdNowIso)
        .maybeSingle();
      if (liveHold) {
        return {
          success: false,
          error: BATCH_HOLD_REFUSAL_MESSAGES.hold_active,
          refresh: true,
        };
      }
    }

    if (order.order_status === 'out_for_delivery' && order.pickup_otp_verified_at) {
      // Idempotent retry: this parcel was already collected.
      // The UI only needs success; the entry order id is enough here.
      return { success: true, data: { orderIds: [orderId], alreadyDispatched: true } };
    }
    if (order.order_status !== 'ready') {
      return { success: false, error: 'Order is not ready for pickup yet' };
    }

    const { data: codeRow, error: codeErr } = await supabaseAdmin
      .from('order_pickup_codes')
      .select('code_hash, closed_at, attempts, locked_until')
      .eq('order_id', orderId)
      .maybeSingle();

    if (codeErr) {
      logger.error('[verifyRiderPickupCode] code read failed:', codeErr);
      return { success: false, error: 'Could not verify pickup code' };
    }
    if (!codeRow) {
      return { success: false, error: 'Pickup code is not ready — ask the restaurant to refresh' };
    }
    if (codeRow.closed_at) {
      return { success: false, error: 'Pickup code is no longer active' };
    }
    if (codeRow.locked_until && new Date(codeRow.locked_until).getTime() > Date.now()) {
      return { success: false, error: 'Too many wrong attempts. Try again in a few minutes.' };
    }

    if (!pickupOtpMatches(normalized, codeRow.code_hash, orderId)) {
      const { data: failure, error: failErr } = await supabaseAdmin.rpc(
        'record_pickup_code_failure',
        {
          p_order_id: orderId,
          p_max_attempts: PICKUP_CODE_MAX_ATTEMPTS,
          p_lockout_seconds: PICKUP_CODE_LOCKOUT_SECONDS,
        },
      );

      if (failErr) {
        logger.error('[verifyRiderPickupCode] failure RPC failed:', failErr);
        return { success: false, error: 'Incorrect pickup code' };
      }

      const attemptRow = Array.isArray(failure) ? failure[0] : failure;
      if (attemptRow?.locked_until) {
        return { success: false, error: 'Too many wrong attempts. Try again in a few minutes.' };
      }

      const attempts = attemptRow?.attempts ?? (codeRow.attempts ?? 0) + 1;
      const remaining = Math.max(0, PICKUP_CODE_MAX_ATTEMPTS - attempts);
      return {
        success: false,
        error: `Incorrect pickup code. ${remaining} attempt${remaining === 1 ? '' : 's'} left.`,
      };
    }

    const soloMetricsPayload = order.batch_id
      ? await soloMetricsForInvalidPrePickupBatch(order.batch_id)
      : null;
    const { data: dispatched, error: verifyErr } = soloMetricsPayload
      ? await supabaseAdmin.rpc('verify_order_pickup_code_v2', {
          p_order_id: orderId,
          p_rider_id: riderId,
          p_solo_metrics: soloMetricsPayload,
        })
      : await supabaseAdmin.rpc('verify_order_pickup_code', {
          p_order_id: orderId,
          p_rider_id: riderId,
        });

    if (verifyErr) {
      logger.error('[verifyRiderPickupCode] verify RPC failed:', verifyErr);
      return { success: false, error: 'Could not confirm pickup' };
    }

    const rows = (dispatched ?? []) as { order_id: string; dispatched: boolean; reason?: string }[];
    if (rows.length === 0 || rows.some((row) => !row.dispatched)) {
      const reason = rows.find((row) => !row.dispatched)?.reason;
      if (reason === 'invalid_payout') {
        return { success: false, error: 'Could not confirm pickup — order details are incomplete. Please try again.' };
      }
      if (reason === 'stale_offer' || reason === 'conflict') {
        return { success: false, error: 'Order state changed. Please try again.' };
      }
      if (reason === 'hold_active') {
        return { success: false, error: BATCH_HOLD_REFUSAL_MESSAGES.hold_active, refresh: true };
      }
      return { success: false, error: 'Order is not ready to dispatch' };
    }

    const orderIds = rows.filter((row) => row.dispatched).map((row) => row.order_id);
    for (const id of orderIds) {
      revalidatePath(`/track/order/${id}`);
      await ensureOrderRoutePolyline(id);
    }
    revalidatePath('/admin/orders');
    revalidatePath('/admin/reports');
    revalidatePath('/rider/dashboard');

    return { success: true, data: { orderIds } };
  } catch (err) {
    logger.error('[verifyRiderPickupCode] failed:', err);
    return { success: false, error: 'Could not confirm pickup' };
  }
}

export async function markOrderAsDeliveredRider(
  sessionToken: string,
  orderId: string,
  riderId: string,
  deliveryCode?: string,
) {
  if (!isValidUUID(orderId) || !isValidUUID(riderId)) {
    return { success: false, error: 'Invalid order or rider ID' };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success) return { success: false, error: session.error };
  if (!session.session || session.session.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match' };
  }

  const { data: order } = await supabaseAdmin
    .from('orders')
    .select('rider_id, order_status, rider_earning, distance_km, created_at, batch_id, batch_index, lat, lng, pickup_otp_verified_at, delivery_code_required, delivery_code_verified_at')
    .eq('id', orderId)
    .single();

  if (order?.rider_id !== riderId) {
    return { success: false, error: 'Not your order' };
  }
  // Retry-safe: a repeat tap after a lost success response must not look like
  // a failure. deliver_order is status-guarded, so nothing is credited twice.
  if (order?.order_status === 'delivered') {
    return { success: true };
  }
  if (order?.order_status !== 'out_for_delivery') {
    return { success: false, error: 'Order must be out for delivery' };
  }

  // VC-5.2: earnings require proof of delivery. Reaching out_for_delivery
  // means the pickup code was verified — require that recorded proof so a
  // forged status alone can't credit the rider.
  if (!order.pickup_otp_verified_at) {
    logger.warn('[markOrderAsDeliveredRider] refused: pickup code not verified', { orderId, riderId });
    return { success: false, error: 'Delivery proof missing: pickup code was not verified' };
  }

  // VC-5.2: require the rider's last known position to be at the delivery
  // address. Missing/implausible GPS is treated as no proof (fail closed).
  const { data: rider } = await supabaseAdmin
    .from('riders')
    .select('current_location, location_updated_at')
    .eq('id', riderId)
    .single();

  const locationUpdatedAt = rider?.location_updated_at;
  const locationAgeMs = typeof locationUpdatedAt === 'string'
    ? Date.now() - new Date(locationUpdatedAt).getTime()
    : Number.NaN;
  if (!Number.isFinite(locationAgeMs) || locationAgeMs > DELIVERY_LOCATION_MAX_AGE_MS) {
    logger.warn('[markOrderAsDeliveredRider] refused: rider location stale', {
      orderId,
      riderId,
      locationUpdatedAt,
      locationAgeMs,
    });
    return { success: false, error: 'Delivery proof missing: rider location unavailable' };
  }

  const loc = rider?.current_location as { lat?: unknown; lng?: unknown } | null;
  const riderLat = loc?.lat;
  const riderLng = loc?.lng;
  if (
    typeof riderLat !== 'number' || typeof riderLng !== 'number' ||
    !isValidLatLng(riderLat, riderLng) ||
    typeof order.lat !== 'number' || typeof order.lng !== 'number'
  ) {
    logger.warn('[markOrderAsDeliveredRider] refused: rider location unavailable', { orderId, riderId });
    return { success: false, error: 'Delivery proof missing: rider location unavailable' };
  }
  const distanceToDeliveryKm = haversineKm(
    { lat: riderLat, lng: riderLng },
    { lat: order.lat, lng: order.lng },
  );
  if (distanceToDeliveryKm > DELIVERY_ARRIVAL_TOLERANCE_KM) {
    logger.warn('[markOrderAsDeliveredRider] refused: rider far from delivery address', {
      orderId, riderId, distanceToDeliveryKm,
    });
    return { success: false, error: 'You are not at the delivery address' };
  }

  if (order && order.batch_id && order.batch_index === 2) {
    try {
      const { data: firstStopRows, error: firstStopError } = await supabaseAdmin
        .from('orders')
        .select('order_status')
        .eq('batch_id', order.batch_id)
        .eq('batch_index', 1)
        .limit(2);
      if (firstStopError || !Array.isArray(firstStopRows)) {
        logger.error('Batch order guard lookup failed:', firstStopError);
        return { success: false, error: 'Could not verify batch delivery order. Please try again.' };
      }
      if (firstStopRows.length > 1) {
        logger.error('Batch order guard found duplicate stop 1 rows:', {
          batchId: order.batch_id,
          count: firstStopRows.length,
        });
        return { success: false, error: 'Could not verify batch delivery order. Please try again.' };
      }
      const firstStop = firstStopRows[0];
      if (
        firstStop &&
        firstStop.order_status !== 'delivered' &&
        firstStop.order_status !== 'cancelled'
      ) {
        return { success: false, error: 'Batch: deliver stop 1 first' };
      }
    } catch (err) {
      logger.error('Batch order guard failed:', err);
      return { success: false, error: 'Could not verify batch delivery order. Please try again.' };
    }
  }

  const payoutConfig = await getRiderPayoutConfig();
  const storedEarning = Number(order?.rider_earning ?? 0);
  const deliveryEarning = storedEarning > 0
    ? storedEarning
    : (order?.distance_km != null
        ? calculateTripPayout(order.distance_km, payoutConfig, {
            placedAt: order.created_at ?? undefined,
          }).total
        : null);
  if (deliveryEarning == null) {
    return { success: false, error: 'Delivery pay unavailable — ask the owner to re-dispatch this order' };
  }

  if (order.delivery_code_required && !order.delivery_code_verified_at) {
    const trimmedCode = typeof deliveryCode === 'string' ? deliveryCode.trim() : '';
    if (!isStoredDeliveryCodeFormat(trimmedCode)) {
      return { success: false, error: `Enter the ${DELIVERY_CODE_LENGTH}-digit delivery code from the customer.` };
    }

    let codeHash: string;
    try {
      codeHash = hashDeliveryCode(trimmedCode, orderId);
    } catch (err) {
      logger.error('[markOrderAsDeliveredRider] delivery code secret misconfigured:', err);
      return { success: false, error: 'Server configuration error' };
    }

    const { data: verifyData, error: verifyError } = await supabaseAdmin.rpc(
      'verify_delivery_code',
      {
        p_order_id: orderId,
        p_rider_id: riderId,
        p_code_hash: codeHash,
      },
    );

    if (verifyError) {
      logger.error('[markOrderAsDeliveredRider] verify_delivery_code failed:', {
        orderId,
        riderId,
        message: verifyError.message,
      });
      return { success: false, error: 'Could not verify delivery code. Please try again.' };
    }

    const verifyRow = (Array.isArray(verifyData) ? verifyData[0] : verifyData) as
      | { status?: string; attempts_remaining?: number | null; locked_until?: string | null }
      | null
      | undefined;

    if (!verifyRow || !verifyRow.status) {
      return { success: false, error: 'Could not verify delivery code. Please try again.' };
    }

    if (verifyRow.status === 'invalid') {
      const rem = typeof verifyRow.attempts_remaining === 'number' ? verifyRow.attempts_remaining : 0;
      return {
        success: false,
        error: `Incorrect delivery code. ${rem} attempt${rem === 1 ? '' : 's'} remaining.`,
      };
    }

    if (verifyRow.status === 'locked') {
      const lockMs = verifyRow.locked_until
        ? new Date(verifyRow.locked_until).getTime() - Date.now()
        : 15 * 60_000;
      const minutes = Number.isFinite(lockMs) ? Math.max(1, Math.ceil(lockMs / 60_000)) : 15;
      return {
        success: false,
        error: `Too many wrong delivery codes. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      };
    }

    if (
      verifyRow.status !== 'ok' &&
      verifyRow.status !== 'already_verified' &&
      verifyRow.status !== 'not_required'
    ) {
      return { success: false, error: 'Delivery verification unavailable. Refresh and try again.' };
    }
  }

  const { error } = await supabaseAdmin.rpc('deliver_order', {
    p_order_id: orderId,
    p_rider_id: riderId,
    p_rider_earning: deliveryEarning,
  });

  if (error) {
    // deliver_order reports every guard failure (wrong rider/status/proof) as
    // one opaque message. Surface an actionable retry instead of the raw text.
    const isStateRefusal = error.message === 'Order not found or delivery proof missing';
    return {
      success: false,
      error: isStateRefusal
        ? 'Delivery not recorded — order state or delivery proof changed. Refresh and try again.'
        : error.message,
    };
  }

  revalidatePath('/admin/orders');
  revalidatePath('/admin/reports');
  revalidatePath(`/track/order/${orderId}`);
  return { success: true };
}

export async function updateLocation(sessionToken: string, riderId: string, lat: number, lng: number) {
  if (!isValidUUID(riderId)) {
    return { success: false, error: 'Invalid rider ID' };
  }
  if (!isValidLatLng(lat, lng)) {
    return { success: false, error: 'Invalid coordinates' };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success) return { success: false, error: session.error };
  if (!session.session || session.session.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match' };
  }

  const limitResult = rateLimit(`rider_location_${riderId}`, 12);
  if (!limitResult.allowed) {
    return { success: false, error: 'Location updates are throttled. Max 12 updates per minute.' };
  }

  const writeResult = await recordRiderLocation(riderId, lat, lng);
  if (!writeResult.success) {
    return { success: false, error: writeResult.error || 'Location write failed' };
  }

  return { success: true };
}

export interface RecordRestaurantArrivalResult {
  success: boolean;
  error?: string;
  refresh?: boolean;
  reason?: string;
  data?: {
    orderId: string;
    arrivedAt: string;
    arrivalLat: number | null;
    arrivalLng: number | null;
    alreadyArrived: boolean;
  };
}

/**
 * Spec #225A ticket #231: record server-verified arrival at the restaurant for
 * the rider's active pre-pickup order. Arrival never changes order status or
 * starts pickup. A successful new arrival triggers the targeted hold-offer
 * alert check (ticket #235).
 */
export async function recordRestaurantArrival(
  sessionToken: string,
  orderId: string,
  riderId: string,
): Promise<RecordRestaurantArrivalResult> {
  if (!isValidUUID(orderId) || !isValidUUID(riderId)) {
    return { success: false, error: 'Invalid order or rider ID' };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success) return { success: false, error: session.error ?? 'Unauthorized' };
  if (!session.session || session.session.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match' };
  }

  const orderLimit = rateLimit(`restaurant_arrival_order_${orderId}`, 12);
  const riderLimit = rateLimit(`restaurant_arrival_rider_${riderId}`, 12);
  if (!orderLimit.allowed || !riderLimit.allowed) {
    return { success: false, error: 'Too many attempts. Try again shortly.' };
  }

  try {
    const { data, error } = await supabaseAdmin.rpc('record_restaurant_arrival', {
      p_order_id: orderId,
      p_rider_id: riderId,
    });
    if (error) {
      logger.error('[recordRestaurantArrival] RPC failed:', error);
      return { success: false, error: 'Could not record arrival. Please try again.', refresh: true };
    }
    const rows = (Array.isArray(data) ? data : data ? [data] : []) as {
      result?: string | null;
      reason?: string | null;
      arrived_at?: string | null;
      arrival_lat?: number | null;
      arrival_lng?: number | null;
    }[];
    const row = rows[0];
    if (!row) {
      return { success: false, error: 'Could not record arrival. Please try again.', refresh: true };
    }
    if (row.result !== 'recorded' && row.result !== 'existing') {
      const reason = row.reason ?? 'conflict';
      return {
        success: false,
        reason,
        error: holdRefusalMessage(reason) ?? 'Could not record arrival. Refresh for the latest state.',
        refresh: true,
      };
    }

    revalidatePath('/rider/dashboard');
    if (row.result === 'recorded') {
      try {
        await alertRiderOnHoldOffer(riderId, 'arrival');
      } catch (alertErr) {
        logger.warn('[recordRestaurantArrival] hold offer alert failed:', alertErr);
      }
    }

    return {
      success: true,
      data: {
        orderId,
        arrivedAt: row.arrived_at ?? new Date().toISOString(),
        arrivalLat: typeof row.arrival_lat === 'number' ? row.arrival_lat : null,
        arrivalLng: typeof row.arrival_lng === 'number' ? row.arrival_lng : null,
        alreadyArrived: row.result === 'existing',
      },
    };
  } catch (err) {
    logger.error('[recordRestaurantArrival] unexpected error:', err);
    return { success: false, error: 'Could not record arrival. Please try again.', refresh: true };
  }
}

export async function setRiderOnline(sessionToken: string, riderId: string, isOnline: boolean) {
  if (!isValidUUID(riderId)) {
    return { success: false, error: 'Invalid rider ID' };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success) return { success: false, error: session.error };
  if (!session.session || session.session.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match' };
  }

  const { error } = await supabaseAdmin
    .from('riders')
    .update({ is_online: isOnline })
    .eq('id', riderId);

  if (error) {
    logger.error('Failed to update rider online status:', error);
    return { success: false, error: error.message };
  }
  return { success: true };
}

export async function getRiderStats(riderId: string, sessionToken?: string) {
  if (!isValidUUID(riderId) || !sessionToken) {
    return {
      totalDeliveries: 0, totalEarnings: 0, todayDeliveries: 0, todayEarnings: 0,
      todayDistanceKm: 0, weekDeliveries: 0, weekEarnings: 0,
    };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success || session.session?.id !== riderId) {
    return {
      totalDeliveries: 0, totalEarnings: 0, todayDeliveries: 0, todayEarnings: 0,
      todayDistanceKm: 0, weekDeliveries: 0, weekEarnings: 0,
    };
  }

  try {
    return await computeRiderStats(riderId);
  } catch (err) {
    logger.error('[RiderActions] getRiderStats fallback:', err);
    return {
      totalDeliveries: 0, totalEarnings: 0, todayDeliveries: 0, todayEarnings: 0,
      todayDistanceKm: 0, weekDeliveries: 0, weekEarnings: 0,
    };
  }
}

export async function getRiderActiveOrders(riderId: string, sessionToken?: string): Promise<{ data: Record<string, unknown>[]; authExpired?: boolean }> {
  if (!isValidUUID(riderId) || !sessionToken) return { data: [], authExpired: false };

  const session = await verifyRiderToken(sessionToken);
  if (session.unavailable) {
    return { data: [], authExpired: false };
  }
  if (!session.success || session.session?.id !== riderId) {
    return { data: [], authExpired: true };
  }

  try {
    return { data: await fetchActiveOrders(riderId) };
  } catch (err) {
    logger.error('[RiderActions] getRiderActiveOrders fallback:', err);
    return { data: [] };
  }
}

/**
 * One round trip for the dashboard 10s poll: single token verify
 * (verifyRiderToken already enforces token_version + is_active) then the
 * data reads in parallel via `readRiderDashboardData`.
 */
export async function getRiderDashboardData(
  sessionToken: string,
  riderId: string,
): Promise<RiderDashboardData> {
  if (!isValidUUID(riderId) || !sessionToken) {
    return { success: false, authExpired: true };
  }

  let session: Awaited<ReturnType<typeof verifyRiderToken>>;
  try {
    session = await withTimeout(
      verifyRiderToken(sessionToken),
      RIDER_DB_TIMEOUT_MS,
      'rider token verify',
    );
  } catch (err) {
    logger.error('[RiderActions] dashboard token verification failed or timed out', err);
    return { success: false, authExpired: false, error: 'Dashboard refresh timed out' };
  }

  if (session.unavailable) {
    return { success: false, authExpired: false, error: 'Dashboard refresh temporarily unavailable' };
  }

  if (!session.success || session.session?.id !== riderId) {
    return { success: false, authExpired: true };
  }

  return readRiderDashboardData(riderId);
}

export async function getRiderActiveOrder(riderId: string, sessionToken?: string) {
  if (!isValidUUID(riderId) || !sessionToken) return null;

  const session = await verifyRiderToken(sessionToken);
  if (!session.success || session.session?.id !== riderId) return null;

  const { data } = await supabaseAdmin
    .from('orders')
    .select(RIDER_ACTIVE_ORDER_COLUMNS)
    .eq('rider_id', riderId)
    .not('order_status', 'in', '("delivered","cancelled")')
    .limit(2);
  // If batch mode is removed or frontend expects a single active order,
  // return the first one. For multiple active orders, frontend must be updated.
  return data && data.length > 0
    ? sanitizeRiderActiveOrder(data[0] as unknown as Record<string, unknown>)
    : null;
}

export interface RiderOffersResult {
  success: boolean;
  data?: OrderRecord[];
  secondOrderOffer?: SecondOrderOffer | null;
  error?: string;
}

export async function getOffersForRider(
  sessionToken: string
): Promise<RiderOffersResult> {
  try {
    const session = await verifyRiderToken(sessionToken);
    if (!session.success || !session.session?.id) {
      return { success: false, error: 'Invalid session' };
    }
    const riderId = session.session.id;

    const { data: riderRow, error: riderErr } = await (supabaseAdmin as unknown as {
      from: (t: string) => {
        select: (cols: string) => {
          eq: (c: string, v: string) => {
            single: () => Promise<{
              data: {
                is_online?: boolean | null;
                outstanding_penalty_debt?: number | null;
                order_returns?: { status?: string | null; created_at?: string | null }[] | null;
                current_location?: unknown;
                location_updated_at?: string | null;
              } | null;
              error: unknown;
            }>;
          };
        };
      };
    })
      .from('riders')
      .select('is_online, outstanding_penalty_debt, order_returns(id, status, created_at), current_location, location_updated_at')
      .eq('id', riderId)
      .single();

    if (riderErr) {
      logger.error('getOffersForRider rider fetch failed:', riderErr);
      return { success: false, error: 'Invalid session' };
    }

    if (riderRow && (riderRow as { is_online?: boolean | null }).is_online === false) {
      return { success: true, data: [], secondOrderOffer: null };
    }

    // Ticket 11: no new offers while rider profile is locked (debt > 0 or overdue pending return).
    if (isRiderLockedForOffers(riderRow)) {
      return { success: true, data: [], secondOrderOffer: null };
    }

    const batchingEnabled = await isAutomaticBatchingEnabled();

    const { data: activeOrders, error: activeErr } = await supabaseAdmin
      .from('orders')
      .select('id, order_status, rider_id, restaurant_id, batch_id, lat, lng, distance_km, duration_seconds, prep_deadline, accepted_at, rider_accepted_at, created_at, eta_minutes, rider_earning, rider_peak_pay, rapido_booked_at, pickup_otp_verified_at, rider_started_at, pickup_issue_at, food_ready_at, restaurant_arrived_at, restaurant_arrival_lat, restaurant_arrival_lng, batching_suppressed_at')
      .eq('rider_id', riderId)
      .not('order_status', 'in', '("delivered","cancelled")')
      .limit(2);

    if (activeErr) {
      logger.error('getOffersForRider active orders failed:', activeErr);
      return { success: false, error: activeErr.message };
    }

    const active = ((activeOrders as unknown as SecondOrderOrderRow[] | null) || []);

    if (active.length >= 2) {
      return { success: true, data: [], secondOrderOffer: null };
    }

    if (active.length === 1 && !batchingEnabled) {
      return { success: true, data: [], secondOrderOffer: null };
    }

    let offerNowMs: number | null = null;
    let holdMode = false;
    const invalidActiveBatchIds = new Set<string>();
    if (active.length === 1) {
      const activeRow = active[0];
      const riderLocation = toRiderLocationSnapshot(
        riderRow?.current_location,
        riderRow?.location_updated_at,
      );
      offerNowMs = (await getDbNow()).getTime();
      // Hold path: rider has a verified restaurant arrival and is still fresh
      // and near the restaurant. Otherwise the existing ready-only path runs.
      holdMode = isRiderAtRestaurantForHold({
        active: activeRow,
        riderLocation,
        restaurant: getRestoCoordinates(),
        nowMs: offerNowMs,
      });
      const activeEligibilityOpts = holdMode
        ? { allowBatched: true, holdMode: true, nowMs: offerNowMs }
        : { allowBatched: true };
      if (!isActiveOrderEligibleForSecondOrder(activeRow, new Set(), activeEligibilityOpts)) {
        return { success: true, data: [], secondOrderOffer: null };
      }
      if (activeRow.batch_id) {
        if (!(await isInvalidPrePickupBatch(activeRow.batch_id))) {
          return { success: true, data: [], secondOrderOffer: null };
        }
        invalidActiveBatchIds.add(activeRow.batch_id);
      }
      if (!holdMode && !isRiderLocationFresh(riderLocation, offerNowMs)) {
        return { success: true, data: [], secondOrderOffer: null };
      }
    }

    const { data: candidatesRaw, error: candErr } = await supabaseAdmin
      .from('orders')
      .select('id, order_status, rider_id, restaurant_id, batch_id, lat, lng, distance_km, duration_seconds, prep_deadline, accepted_at, created_at, eta_minutes, rider_earning, rider_peak_pay, rapido_booked_at, pickup_otp_verified_at, rider_started_at, pickup_issue_at, food_ready_at, restaurant_arrived_at, restaurant_arrival_lat, restaurant_arrival_lng, batching_suppressed_at')
      .is('rider_id', null)
      .is('rapido_booked_at', null)
      .is('pickup_issue_at', null)
      .in('order_status', ['preparing', 'ready'])
      .order('created_at', { ascending: true });

    if (candErr) {
      logger.error('getOffersForRider candidate fetch failed:', candErr);
      return { success: false, error: candErr.message };
    }

    const projectOfferForRider = (order: Record<string, unknown>) => {
      const proj: Record<string, unknown> = {
        id: order.id,
        order_status: order.order_status,
        rider_id: null,
        lat: order.lat ?? null,
        lng: order.lng ?? null,
        created_at: order.created_at ?? '',
        prep_deadline: order.prep_deadline ?? null,
      };
      if (order.distance_km !== undefined) proj.distance_km = order.distance_km;
      if (order.duration_seconds !== undefined) proj.duration_seconds = order.duration_seconds;
      if (order.pickup_area !== undefined) proj.pickup_area = order.pickup_area;
      if (order.rider_earning !== undefined) proj.rider_earning = order.rider_earning;
      return proj;
    };
    const needsProjectedEarning = (order: unknown) => {
      const row = order as { rider_earning?: number | null; distance_km?: number | null };
      const distance = Number(row.distance_km);
      return (
        row.rider_earning === null &&
        row.distance_km != null &&
        Number.isFinite(distance) &&
        distance > 0
      );
    };

    const staleCheckNowMs = offerNowMs ?? Date.now();
    let candidates = ((candidatesRaw as unknown as OrderRecord[]) || []).filter(o => !isOrderStale(o as unknown as { prep_deadline?: string | null; created_at?: string | null }, staleCheckNowMs));
    candidates = candidates.filter(o => (o as unknown as { lat: number | null; lng: number | null }).lat != null && (o as unknown as { lat: number | null; lng: number | null }).lng != null);
    candidates = candidates.filter(o => (o as unknown as { rapido_booked_at?: string | null }).rapido_booked_at == null);
    candidates = candidates.filter(o => (o as unknown as { pickup_issue_at?: string | null }).pickup_issue_at == null);

    const { data: rejectionsData } = await (supabaseAdmin as unknown as {
      from: (t: string) => {
        select: (cols: string) => { eq: (c: string, v: string) => Promise<{ data: RiderOfferRejectionRow[] | null; error: unknown }> };
      };
    })
      .from('rider_offer_rejections')
      .select('order_id, rejected_at')
      .eq('rider_id', riderId);
    const rejections = Array.isArray(rejectionsData) ? rejectionsData : [];

    if (active.length === 0) {
      if (rejections.length > 0) {
        const nowMs = (await getDbNow()).getTime();
        const cooldownMs = OFFER_REJECT_COOLDOWN_SECONDS * 1000;
        const rejectedSet = new Set<string>();
        for (const r of rejections) {
          const ts = new Date(r.rejected_at).getTime();
          if (!Number.isNaN(ts) && nowMs - ts < cooldownMs) {
            rejectedSet.add(r.order_id);
          }
        }
        if (rejectedSet.size > 0) {
          candidates = candidates.filter(c => !rejectedSet.has(c.id));
        }
      }
      const payoutConfig = candidates.some(needsProjectedEarning)
        ? await getRiderPayoutConfig()
        : null;
      return {
        success: true,
        data: candidates.map((c) => {
          const order = c as unknown as Record<string, unknown>;
          if (!payoutConfig || !needsProjectedEarning(order)) {
            return projectOfferForRider(order);
          }
          const rawPeak = order.rider_peak_pay == null ? null : Number(order.rider_peak_pay);
          const projected = calculateTripPayout(Number(order.distance_km), payoutConfig, {
            placedAt: typeof order.created_at === 'string' ? order.created_at : undefined,
            ...(rawPeak === null
              ? {}
              : { frozenPeakPay: Number.isFinite(rawPeak) && rawPeak >= 0 ? rawPeak : 0 }),
          });
          return projectOfferForRider({ ...order, rider_earning: projected.total });
        }) as unknown as OrderRecord[],
        secondOrderOffer: null,
      };
    }

    const activeRow = active[0];
    const tripStartIso = activeTripStartIso(activeRow);
    const holdEligibilityOpts = holdMode
      ? { allowBatched: true, holdMode: true, nowMs: offerNowMs ?? undefined }
      : { allowBatched: true };
    const baseCandidateRows = candidates
      .map(c => c as unknown as SecondOrderOrderRow)
      .filter(c =>
        isCandidateOrderEligibleForSecondOrder(c, activeRow.restaurant_id, new Set(), holdEligibilityOpts),
      )
      .filter(c => !isCandidateRejectedForCurrentTrip(rejections, c.id, tripStartIso));
    if (baseCandidateRows.length === 0) {
      return { success: true, data: [], secondOrderOffer: null };
    }

    const invalidBatchIds = new Set<string>(invalidActiveBatchIds);
    const candidateBatchIds = [
      ...new Set(
        baseCandidateRows
          .map((c) => c.batch_id)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    ];
    await Promise.all(
      candidateBatchIds.map(async (id) => {
        if (await isInvalidPrePickupBatch(id)) invalidBatchIds.add(id);
      }),
    );
    const batchFilterOpts = holdMode
      ? { ...holdEligibilityOpts, invalidPrePickupBatchIds: invalidBatchIds }
      : { invalidPrePickupBatchIds: invalidBatchIds };
    const candidateRows = baseCandidateRows.filter((c) =>
      isCandidateOrderEligibleForSecondOrder(c, activeRow.restaurant_id, new Set(), batchFilterOpts),
    );
    if (candidateRows.length === 0) {
      return { success: true, data: [], secondOrderOffer: null };
    }

    const pickupOrderIds = [activeRow.id, ...candidateRows.map(c => c.id)];
    const { data: pickupRows, error: pickupErr } = await supabaseAdmin
      .from('order_pickup_codes')
      .select('order_id, closed_at')
      .in('order_id', pickupOrderIds);
    if (pickupErr) {
      logger.error('getOffersForRider pickup-code fetch failed:', pickupErr);
      return { success: true, data: [], secondOrderOffer: null };
    }
    const closedCodes = closedPickupCodeIds(pickupRows as unknown as ClosedPickupCodeRow[] | null);
    if (
      !isActiveOrderEligibleForSecondOrder(activeRow, closedCodes, {
        ...holdEligibilityOpts,
        invalidPrePickupBatchIds: invalidBatchIds,
      })
    ) {
      return { success: true, data: [], secondOrderOffer: null };
    }
    const eligibleCandidates = candidateRows.filter((c) =>
      isCandidateOrderEligibleForSecondOrder(c, activeRow.restaurant_id, closedCodes, {
        ...holdEligibilityOpts,
        invalidPrePickupBatchIds: invalidBatchIds,
      }),
    );
    if (eligibleCandidates.length === 0) {
      return { success: true, data: [], secondOrderOffer: null };
    }

    const payoutConfig = await getRiderPayoutConfig();
    const riderLocation = toRiderLocationSnapshot(
      riderRow?.current_location,
      riderRow?.location_updated_at,
    );
    const offer = selectBestSecondOrderOffer({
      activeOrder: toOrderSnapshot(activeRow),
      candidateOrders: eligibleCandidates.map(toOrderSnapshot),
      riderLocation,
      restaurant: getRestoCoordinates(),
      nowMs: offerNowMs ?? (await getDbNow()).getTime(),
      payoutConfig,
      resolveLeg: resolveCachedOrEstimatedLeg,
      holdMode,
    });

    return { success: true, data: [], secondOrderOffer: offer };
  } catch (err) {
    logger.error('getOffersForRider unexpected error:', err);
    return { success: false, error: err instanceof Error ? err.message : 'Failed to fetch offers' };
  }
}

export async function getUnassignedOrders(sessionToken: string) {
  const res = await getOffersForRider(sessionToken);
  if (!res.success || !res.data) return [];
  return res.data;
}

export async function rejectOffer(sessionToken: string, orderId: string): Promise<{ success: boolean; error?: string }> {
  try {
    const session = await verifyRiderToken(sessionToken);
    if (!session.success || !session.session?.id) {
      return { success: false, error: 'Invalid session' };
    }
    if (!isValidUUID(orderId)) {
      return { success: false, error: 'Invalid order ID' };
    }
    const riderId = session.session.id;
    const dbNow = await getDbNow();
    const nowIso = dbNow.toISOString();
    const { error: upsertError } = await (supabaseAdmin as unknown as {
      from: (t: string) => {
        upsert: (payload: Record<string, unknown>, opts: Record<string, unknown>) => Promise<{ error: { message: string } | null }>;
      };
    })
      .from('rider_offer_rejections')
      .upsert({ rider_id: riderId, order_id: orderId, rejected_at: nowIso }, { onConflict: 'rider_id,order_id' });

    if (upsertError) {
      return { success: false, error: upsertError.message };
    }

    try {
      const cutoff = new Date(dbNow.getTime() - 24 * 60 * 60 * 1000).toISOString();
      await (supabaseAdmin as unknown as {
        from: (t: string) => { delete: () => { lt: (col: string, val: string) => Promise<unknown> } };
      })
        .from('rider_offer_rejections')
        .delete()
        .lt('rejected_at', cutoff);
    } catch {
      // best-effort
    }

    return { success: true };
  } catch (err) {
    logger.error('rejectOffer unexpected error:', err);
    return { success: false, error: err instanceof Error ? err.message : 'Failed to reject offer' };
  }
}

export type SecondOrderOfferFailureCode =
  | 'INVALID_REQUEST'
  | 'STALE_OFFER'
  | 'CHANGED_PAYOUT'
  | 'REFUSED'
  | 'CONFLICT';

export interface AcceptSecondOrderOfferResult {
  success: boolean;
  code?: SecondOrderOfferFailureCode;
  reason?: string;
  refresh?: boolean;
  error?: string;
  data?: {
    batchId: string;
    orderIds: string[];
    stopOrder: [string, string];
    combinedPayout: number;
    currentEarning: number;
    additionalEarning: number;
    firstStopPayout: SecondOrderOffer['firstStopPayout'];
    secondStopPayout: SecondOrderOffer['secondStopPayout'];
    holdId?: string | null;
    holdExpiresAt?: string | null;
    holdOutcome?: string | null;
  };
}

function staleOfferResult(error = 'This offer is no longer available. Refreshing the latest offer.'): AcceptSecondOrderOfferResult {
  return { success: false, code: 'STALE_OFFER', refresh: true, error };
}

function mapRpcRefusal(reason: string | null | undefined): AcceptSecondOrderOfferResult {
  switch (reason) {
    case 'batching_disabled':
      return { ...staleOfferResult(), reason: 'batching_disabled' };
    case 'not_at_restaurant':
      return {
        ...staleOfferResult(BATCH_HOLD_REFUSAL_MESSAGES.not_at_restaurant),
        reason: 'not_at_restaurant',
      };
    case 'stale_order':
      return {
        ...staleOfferResult(BATCH_HOLD_REFUSAL_MESSAGES.stale_order),
        reason: 'stale_order',
      };
    case 'hold_active':
      return {
        success: false,
        code: 'REFUSED',
        reason: 'hold_active',
        refresh: true,
        error: BATCH_HOLD_REFUSAL_MESSAGES.hold_active,
      };
    case 'stale_active':
    case 'stale_location':
    case 'stale_offer':
    case 'active_not_found':
    case 'candidate_not_found':
    case 'candidate_unavailable':
      return staleOfferResult('This offer changed. Refreshing the latest offer.');
    case 'suppressed':
      return {
        success: false,
        code: 'REFUSED',
        reason: 'suppressed',
        refresh: true,
        error: 'This offer was declined for your current trip.',
      };
    case 'rider_not_found':
    case 'rider_ineligible':
      return {
        success: false,
        code: 'REFUSED',
        reason: reason ?? 'rider_ineligible',
        refresh: true,
        error: 'You are not eligible for this offer right now.',
      };
    case 'pickup_started':
      return {
        success: false,
        code: 'REFUSED',
        reason: 'pickup_started',
        refresh: true,
        error: 'Pickup has already started for one of these orders.',
      };
    case 'invalid_state':
    case 'already_batched':
    case 'capacity':
    case 'restaurant_mismatch':
      return {
        success: false,
        code: 'REFUSED',
        reason: reason ?? 'invalid_state',
        refresh: true,
        error: 'The order state changed. Refreshing the latest offer.',
      };
    case 'invalid_stop_order':
      return staleOfferResult('The offer sequence changed. Refreshing the latest offer.');
    case 'invalid_payout':
      return {
        success: false,
        code: 'CONFLICT',
        reason: 'invalid_payout',
        refresh: true,
        error: 'Could not accept this offer — order details need refreshing. Please try again.',
      };
    default:
      return {
        success: false,
        code: 'CONFLICT',
        reason: reason ?? 'conflict',
        refresh: true,
        error: 'Could not accept this offer. Please try again.',
      };
  }
}

interface AcceptSecondOrderRpcRow {
  accepted?: boolean | null;
  batch_id?: string | null;
  order_ids?: string[] | null;
  stop_order?: unknown;
  reason?: string | null;
  hold_id?: string | null;
  hold_expires_at?: string | null;
  hold_outcome?: string | null;
}

interface HoldOrderPayoutRow {
  id: string;
  rider_earning: number | string | null;
  rider_base_pay: number | string | null;
  rider_return_pay: number | string | null;
  rider_peak_pay: number | string | null;
  distance_km: number | string | null;
  created_at: string | null;
}

function holdStopPayoutFromRow(row: HoldOrderPayoutRow): AutomaticBatchPayout {
  const basePay = toNumberOrNull(row.rider_base_pay) ?? 0;
  const returnPay = toNumberOrNull(row.rider_return_pay) ?? 0;
  const peakPay = toNumberOrNull(row.rider_peak_pay) ?? 0;
  const total = toNumberOrNull(row.rider_earning) ?? round2(basePay + returnPay + peakPay);
  return { orderId: row.id, basePay, returnPay, peakPay, total };
}

/**
 * Explicit second-order acceptance contract. Recomputes compatibility and
 * quote against current DB state, compares them with the displayed offer, and
 * calls the atomic DB RPC. Never silently accepts the candidate as a solo
 * order on rejection/staleness.
 */
export async function acceptSecondOrderOffer(
  sessionToken: string,
  riderId: string,
  offeredOffer: SecondOrderOffer,
): Promise<AcceptSecondOrderOfferResult> {
  if (!isValidUUID(riderId) || !isValidSecondOrderOfferPayload(offeredOffer, isValidUUID)) {
    return { success: false, code: 'INVALID_REQUEST', refresh: false, error: 'Invalid second-order offer request' };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success) {
    return { success: false, code: 'INVALID_REQUEST', refresh: false, error: session.error || 'Invalid session' };
  }
  if (!session.session || session.session.id !== riderId) {
    return { success: false, code: 'INVALID_REQUEST', refresh: false, error: 'Unauthorized: rider session does not match' };
  }

  if (!(await isAutomaticBatchingEnabled())) {
    return { ...staleOfferResult(), reason: 'batching_disabled' };
  }

  try {
    const { data: riderRow, error: riderErr } = await supabaseAdmin
      .from('riders')
      .select('phone, is_online, is_active, outstanding_penalty_debt, order_returns(id, status, created_at), current_location, location_updated_at')
      .eq('id', riderId)
      .single();
    if (riderErr || !riderRow) {
      logger.error('[acceptSecondOrderOffer] rider fetch failed:', riderErr);
      return staleOfferResult();
    }
    if (riderRow.is_online === false) {
      return {
        success: false,
        code: 'REFUSED',
        reason: 'rider_offline',
        refresh: false,
        error: 'Rider is offline',
      };
    }
    if (isRiderLockedForOffers(riderRow)) {
      return {
        success: false,
        code: 'REFUSED',
        reason: 'rider_locked',
        refresh: false,
        error: RIDER_PROFILE_LOCK_ERROR,
      };
    }

    const { data: existingHoldRaw } = await supabaseAdmin
      .from('batch_holds')
      .select('id, batch_id, active_order_id, first_order_id, second_order_id, expires_at, outcome, active_snapshot')
      .eq('rider_id', riderId)
      .eq('active_order_id', offeredOffer.activeOrderId)
      .eq('candidate_order_id', offeredOffer.candidateOrderId)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle();
    if (existingHoldRaw) {
      const existingHold = existingHoldRaw as {
        id: string;
        batch_id: string;
        active_order_id: string;
        first_order_id: string;
        second_order_id: string;
        expires_at: string;
        outcome: string | null;
        active_snapshot: { rider_earning?: unknown } | null;
      };
      const existingExpiresMs = Date.parse(existingHold.expires_at);
      const existingLive =
        existingHold.outcome == null &&
        Number.isFinite(existingExpiresMs) &&
        (await getDbNow()).getTime() < existingExpiresMs;
      if (
        offeredOffer.firstOrderId !== existingHold.first_order_id ||
        offeredOffer.secondOrderId !== existingHold.second_order_id
      ) {
        return staleOfferResult();
      }
      if (existingHold.outcome === 'succeeded' || existingLive) {
        const orderIds: [string, string] = [
          existingHold.first_order_id,
          existingHold.second_order_id,
        ];
        const { data: holdOrdersRaw, error: holdOrdersErr } = await supabaseAdmin
          .from('orders')
          .select(
            'id, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay, distance_km, created_at',
          )
          .in('id', orderIds);
        if (holdOrdersErr) {
          logger.error(
            '[acceptSecondOrderOffer] hold order payout fetch failed:',
            holdOrdersErr,
          );
          return {
            success: false,
            code: 'CONFLICT',
            refresh: true,
            error: 'Could not verify the accepted batch. Please refresh.',
          };
        }
        const holdOrders = (holdOrdersRaw as unknown as HoldOrderPayoutRow[] | null) ?? [];
        const firstOrderRow = holdOrders.find((o) => o.id === existingHold.first_order_id);
        const secondOrderRow = holdOrders.find((o) => o.id === existingHold.second_order_id);
        const activeOrderRow = holdOrders.find((o) => o.id === existingHold.active_order_id);
        if (!firstOrderRow || !secondOrderRow || !activeOrderRow) {
          return staleOfferResult();
        }
        const firstStopPayout = holdStopPayoutFromRow(firstOrderRow);
        const secondStopPayout = holdStopPayoutFromRow(secondOrderRow);
        const combinedPayout = round2(firstStopPayout.total + secondStopPayout.total);
        const snapshotEarning = toNumberOrNull(existingHold.active_snapshot?.rider_earning);
        let currentEarning = snapshotEarning;
        if (currentEarning == null) {
          const distanceKm = toNumberOrNull(activeOrderRow.distance_km);
          if (distanceKm == null) return staleOfferResult();
          const payoutConfig = await getRiderPayoutConfig();
          currentEarning = calculateTripPayout(distanceKm, payoutConfig, {
            placedAt: activeOrderRow.created_at ?? undefined,
            frozenPeakPay: toNumberOrNull(activeOrderRow.rider_peak_pay) ?? 0,
          }).total;
        }
        return {
          success: true,
          data: {
            batchId: existingHold.batch_id,
            orderIds,
            stopOrder: orderIds,
            combinedPayout,
            currentEarning,
            additionalEarning: round2(combinedPayout - currentEarning),
            firstStopPayout,
            secondStopPayout,
            holdId: existingHold.id,
            holdExpiresAt: existingHold.expires_at,
            holdOutcome: existingHold.outcome,
          },
        };
      }
      return staleOfferResult();
    }

    const { data: activeRows, error: activeErr } = await supabaseAdmin
      .from('orders')
      .select('id, order_status, rider_id, restaurant_id, batch_id, lat, lng, distance_km, duration_seconds, prep_deadline, accepted_at, rider_accepted_at, created_at, eta_minutes, rider_earning, rider_peak_pay, rapido_booked_at, pickup_otp_verified_at, rider_started_at, pickup_issue_at, food_ready_at, restaurant_arrived_at, restaurant_arrival_lat, restaurant_arrival_lng, batching_suppressed_at')
      .eq('rider_id', riderId)
      .not('order_status', 'in', '("delivered","cancelled")')
      .limit(2);
    if (activeErr) {
      logger.error('[acceptSecondOrderOffer] active order fetch failed:', activeErr);
      return {
        success: false,
        code: 'CONFLICT',
        refresh: true,
        error: 'Could not verify your current trip. Please try again.',
      };
    }
    const activeList = (activeRows as unknown as SecondOrderOrderRow[] | null) || [];
    if (activeList.length !== 1 || activeList[0].id !== offeredOffer.activeOrderId) {
      return staleOfferResult();
    }
    const activeRow = activeList[0];
    const offerNowMs = (await getDbNow()).getTime();
    const riderLocation = toRiderLocationSnapshot(
      riderRow.current_location,
      riderRow.location_updated_at,
    );
    const restaurantCoords = getRestoCoordinates();
    const atRestaurant = isRiderAtRestaurantForHold({
      active: activeRow,
      riderLocation,
      restaurant: restaurantCoords,
      nowMs: offerNowMs,
    });
    const holdMode = atRestaurant;
    if (Boolean(offeredOffer.holdMode) !== holdMode) {
      return atRestaurant
        ? staleOfferResult('You are at the restaurant. Refreshing the hold offer.')
        : staleOfferResult();
    }
    const eligibilityOpts = holdMode
      ? { allowBatched: true, holdMode: true, nowMs: offerNowMs }
      : { allowBatched: true };
    if (!isActiveOrderEligibleForSecondOrder(activeRow, new Set(), eligibilityOpts)) {
      return staleOfferResult();
    }
    const { data: candidateData, error: candidateErr } = await supabaseAdmin
      .from('orders')
      .select('id, order_status, rider_id, restaurant_id, batch_id, lat, lng, distance_km, duration_seconds, prep_deadline, accepted_at, created_at, eta_minutes, rider_earning, rider_peak_pay, rapido_booked_at, pickup_otp_verified_at, rider_started_at, pickup_issue_at, food_ready_at, restaurant_arrived_at, restaurant_arrival_lat, restaurant_arrival_lng, batching_suppressed_at')
      .eq('id', offeredOffer.candidateOrderId)
      .single();
    if (candidateErr || !candidateData) {
      return staleOfferResult();
    }
    const candidateRow = candidateData as unknown as SecondOrderOrderRow;
    if (
      isOrderStale(candidateRow as unknown as { prep_deadline?: string | null; created_at?: string | null }, offerNowMs) ||
      !isCandidateOrderEligibleForSecondOrder(candidateRow, activeRow.restaurant_id, new Set(), eligibilityOpts)
    ) {
      return staleOfferResult();
    }

    const { data: rejectionsData, error: rejectionsErr } = await (supabaseAdmin as unknown as {
      from: (t: string) => {
        select: (cols: string) => { eq: (c: string, v: string) => Promise<{ data: RiderOfferRejectionRow[] | null; error: unknown }> };
      };
    })
      .from('rider_offer_rejections')
      .select('order_id, rejected_at')
      .eq('rider_id', riderId);
    if (rejectionsErr) {
      logger.error('[acceptSecondOrderOffer] rejection fetch failed:', rejectionsErr);
      return {
        success: false,
        code: 'CONFLICT',
        refresh: true,
        error: 'Could not verify offer state. Please try again.',
      };
    }
    const rejections = (rejectionsData as unknown as RiderOfferRejectionRow[] | null) || [];
    if (isCandidateRejectedForCurrentTrip(rejections, candidateRow.id, activeTripStartIso(activeRow))) {
      return mapRpcRefusal('suppressed');
    }

    const { data: pickupRows, error: pickupErr } = await supabaseAdmin
      .from('order_pickup_codes')
      .select('order_id, closed_at')
      .in('order_id', [activeRow.id, candidateRow.id]);
    if (pickupErr) {
      logger.error('[acceptSecondOrderOffer] pickup-code fetch failed:', pickupErr);
      return {
        success: false,
        code: 'CONFLICT',
        refresh: true,
        error: 'Could not verify pickup state. Please try again.',
      };
    }
    const closedCodes = closedPickupCodeIds(pickupRows as unknown as ClosedPickupCodeRow[] | null);
    if (
      !isActiveOrderEligibleForSecondOrder(activeRow, closedCodes, eligibilityOpts) ||
      !isCandidateOrderEligibleForSecondOrder(candidateRow, activeRow.restaurant_id, closedCodes, eligibilityOpts)
    ) {
      return staleOfferResult();
    }

    const payoutConfig = await getRiderPayoutConfig();
    const activeOrderSnapshot = toOrderSnapshot(activeRow);
    const candidateOrderSnapshot = toOrderSnapshot(candidateRow);
    const evaluation = evaluateAutomaticBatch({
      activeOrder: activeOrderSnapshot,
      candidateOrder: candidateOrderSnapshot,
      riderLocation,
      restaurant: restaurantCoords,
      nowMs: offerNowMs,
      payoutConfig,
      resolveLeg: resolveCachedOrEstimatedLeg,
      holdMode,
    });
    if (!evaluation.compatible) {
      return staleOfferResult('This offer is no longer compatible. Refreshing the latest offer.');
    }
    const recomputed = evaluation.offer;

    if (
      offeredOffer.stopOrder[0] !== recomputed.stopOrder[0] ||
      offeredOffer.stopOrder[1] !== recomputed.stopOrder[1] ||
      offeredOffer.firstOrderId !== recomputed.firstOrderId ||
      offeredOffer.secondOrderId !== recomputed.secondOrderId ||
      offeredOffer.version !== recomputed.version ||
      Boolean(offeredOffer.holdMode) !== Boolean(recomputed.holdMode) ||
      (offeredOffer.kitchenWaitMinutes ?? 0) !== (recomputed.kitchenWaitMinutes ?? 0) ||
      !secondOrderOfferRouteEqual(offeredOffer.route, recomputed.route) ||
      !secondOrderOfferDeadlinesEqual(offeredOffer, recomputed)
    ) {
      return staleOfferResult();
    }
    if (!secondOrderOfferQuoteMatches(offeredOffer, recomputed)) {
      return {
        success: false,
        code: 'CHANGED_PAYOUT',
        reason: 'payout_changed',
        refresh: true,
        error: 'The payout changed. Refreshing the latest offer.',
      };
    }

    const tripDistanceKm =
      recomputed.route.legs.riderToRestaurant.distanceKm +
      recomputed.route.legs.restaurantToFirstStop.distanceKm +
      recomputed.route.legs.firstStopToSecondStop.distanceKm;

    const activeBatchId = activeRow.batch_id ?? null;
    const candidateBatchId = candidateRow.batch_id ?? null;
    let activeSoloMetrics: InvalidPrePickupBatchPayload | null = null;
    let candidateSoloMetrics: InvalidPrePickupBatchPayload | null = null;
    if (activeBatchId) {
      activeSoloMetrics = await soloMetricsForInvalidPrePickupBatch(activeBatchId);
    }
    if (candidateBatchId && candidateBatchId !== activeBatchId) {
      candidateSoloMetrics = await soloMetricsForInvalidPrePickupBatch(candidateBatchId);
    }

    const acceptArgs = {
      p_rider_id: riderId,
      p_active_order_id: activeRow.id,
      p_candidate_order_id: candidateRow.id,
      p_first_order_id: recomputed.firstOrderId,
      p_second_order_id: recomputed.secondOrderId,
      p_first_base_pay: recomputed.firstStopPayout.basePay,
      p_first_return_pay: recomputed.firstStopPayout.returnPay,
      p_second_base_pay: recomputed.secondStopPayout.basePay,
      p_second_return_pay: recomputed.secondStopPayout.returnPay,
      p_expected_restaurant_id: activeRow.restaurant_id ?? null,
      p_expected_active_status: activeOrderSnapshot.orderStatus ?? null,
      p_expected_active_distance_km: activeOrderSnapshot.distanceKm,
      p_expected_active_duration_seconds: activeOrderSnapshot.durationSeconds,
      p_expected_active_lat: activeOrderSnapshot.lat,
      p_expected_active_lng: activeOrderSnapshot.lng,
      p_expected_active_prep_deadline: activeOrderSnapshot.prepDeadline,
      p_expected_active_accepted_at: activeOrderSnapshot.acceptedAt ?? null,
      p_expected_active_rider_accepted_at: activeOrderSnapshot.riderAcceptedAt ?? null,
      p_expected_active_created_at: activeOrderSnapshot.createdAt ?? null,
      p_expected_active_eta_minutes: activeOrderSnapshot.etaMinutes ?? null,
      p_expected_active_rider_earning: activeOrderSnapshot.riderEarning ?? null,
      p_expected_active_rider_peak_pay: activeOrderSnapshot.riderPeakPay ?? null,
      p_expected_candidate_status: candidateOrderSnapshot.orderStatus ?? null,
      p_expected_candidate_distance_km: candidateOrderSnapshot.distanceKm,
      p_expected_candidate_duration_seconds: candidateOrderSnapshot.durationSeconds,
      p_expected_candidate_lat: candidateOrderSnapshot.lat,
      p_expected_candidate_lng: candidateOrderSnapshot.lng,
      p_expected_candidate_prep_deadline: candidateOrderSnapshot.prepDeadline,
      p_expected_candidate_accepted_at: candidateOrderSnapshot.acceptedAt ?? null,
      p_expected_candidate_created_at: candidateOrderSnapshot.createdAt ?? null,
      p_expected_candidate_eta_minutes: candidateOrderSnapshot.etaMinutes ?? null,
      p_expected_candidate_rider_earning: candidateOrderSnapshot.riderEarning ?? null,
      p_expected_candidate_rider_peak_pay: candidateOrderSnapshot.riderPeakPay ?? null,
      p_expected_rider_location_lat: riderLocation.lat ?? null,
      p_expected_rider_location_lng: riderLocation.lng ?? null,
      p_expected_rider_location_updated_at:
        typeof riderRow.location_updated_at === 'string' ? riderRow.location_updated_at : null,
      p_expected_base_flat_up_to_2_km: payoutConfig.flatUpTo2Km,
      p_expected_base_per_km_above_2: payoutConfig.perKmAbove2,
      p_expected_return_pay_enabled: Boolean(payoutConfig.returnPayEnabled),
      p_expected_return_pay_per_km: payoutConfig.returnPayPerKm ?? DEFAULT_RETURN_PAY_PER_KM,
      p_expected_peak_pay_enabled: Boolean(payoutConfig.peakPayEnabled),
      p_expected_peak_pay_start: payoutConfig.peakPayStart ?? null,
      p_expected_peak_pay_end: payoutConfig.peakPayEnd ?? null,
      p_expected_peak_pay_amount: payoutConfig.peakPayAmount ?? DEFAULT_PEAK_PAY_AMOUNT,
      p_trip_distance_km: Math.round(tripDistanceKm * 100) / 100,
    };
    const { data: rpcData, error: rpcError } = holdMode
      ? await supabaseAdmin.rpc('accept_second_order_batch_hold', {
          ...acceptArgs,
          p_active_solo_metrics: activeSoloMetrics,
          p_candidate_solo_metrics: candidateSoloMetrics,
        })
      : activeBatchId || candidateBatchId
      ? await supabaseAdmin.rpc('accept_second_order_batch_v3', {
          ...acceptArgs,
          p_active_solo_metrics: activeSoloMetrics,
          p_candidate_solo_metrics: candidateSoloMetrics,
        })
      : await supabaseAdmin.rpc('accept_second_order_batch_v2', acceptArgs);

    if (rpcError) {
      logger.error('[acceptSecondOrderOffer] RPC failed:', rpcError);
      return {
        success: false,
        code: 'CONFLICT',
        reason: 'rpc_error',
        refresh: true,
        error: 'Could not accept this offer — the order state changed. Refreshing the latest offer.',
      };
    }

    const rpcRows = (Array.isArray(rpcData) ? rpcData : rpcData ? [rpcData] : []) as unknown as AcceptSecondOrderRpcRow[];
    const row = rpcRows[0];
    if (!row) {
      return {
        success: false,
        code: 'CONFLICT',
        reason: 'empty_rpc_response',
        refresh: true,
        error: 'Could not accept this offer. Please try again.',
      };
    }
    if (!row.accepted) {
      return mapRpcRefusal(row.reason);
    }
    if (!row.batch_id) {
      return {
        success: false,
        code: 'CONFLICT',
        reason: 'missing_batch_id',
        refresh: true,
        error: 'Could not accept this offer. Please try again.',
      };
    }

    revalidatePath('/admin/orders');
    revalidatePath('/admin/reports');
    revalidatePath(`/track/order/${activeRow.id}`);
    revalidatePath(`/track/order/${candidateRow.id}`);

    return {
      success: true,
      data: {
        batchId: row.batch_id,
        orderIds: Array.isArray(row.order_ids) ? row.order_ids : [...recomputed.stopOrder],
        stopOrder: recomputed.stopOrder,
        combinedPayout: recomputed.combinedPayout,
        currentEarning: recomputed.currentEarning,
        additionalEarning: recomputed.additionalEarning,
        firstStopPayout: recomputed.firstStopPayout,
        secondStopPayout: recomputed.secondStopPayout,
        ...(row.hold_id !== undefined ? { holdId: row.hold_id } : {}),
        ...(row.hold_expires_at !== undefined ? { holdExpiresAt: row.hold_expires_at } : {}),
        ...(row.hold_outcome !== undefined ? { holdOutcome: row.hold_outcome } : {}),
      },
    };
  } catch (err) {
    logger.error('[acceptSecondOrderOffer] unexpected error:', err);
    return {
      success: false,
      code: 'CONFLICT',
      reason: 'unexpected_error',
      refresh: true,
      error: 'Could not accept this offer. Please try again.',
    };
  }
}

export async function getRiderEarningHistory(
  riderId: string,
  sessionToken?: string,
): Promise<RiderEarningsResponse> {
  if (!isValidUUID(riderId) || !sessionToken) {
    return { success: false, error: 'Invalid rider session' };
  }

  const session = await verifyRiderToken(sessionToken);
  if (!session.success || session.session?.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match' };
  }

  return readRiderEarningsHistory(riderId);
}

export async function getRider24HHistory(sessionToken: string, riderId: string) {
  if (!isValidUUID(riderId)) {
    return { success: false, error: 'Invalid rider ID', data: [] };
  }

  try {
    return await withTimeout(
      loadRider24HHistory(sessionToken, riderId),
      RIDER_DB_TIMEOUT_MS,
      'rider 24h history',
    );
  } catch (err) {
    logger.error('[RiderActions] 24h history failed or timed out', err);
    return { success: false, error: 'History request timed out', data: [] };
  }
}

async function loadRider24HHistory(sessionToken: string, riderId: string) {
  const session = await verifyRiderToken(sessionToken);
  if (!session.success) return { success: false, error: session.error, data: [] };
  if (!session.session || session.session.id !== riderId) {
    return { success: false, error: 'Unauthorized: rider session does not match', data: [] };
  }

  try {
    const rows = await readRider24HHistory(riderId);
    return { success: true, data: rows };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Failed to fetch history';
    return { success: false, error: message, data: [] };
  }
}

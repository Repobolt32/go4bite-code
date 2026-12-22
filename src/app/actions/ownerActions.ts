'use server';

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { verifyAdminSession } from '@/lib/auth';
import { getGoogleMapsRouteData, getGoogleMapsTripRouteData } from '@/lib/distanceRoutes';
import { calculateETA } from '@/lib/distance';
import { resolveBatchGate } from '@/lib/batchMatrix';
import {
  estimateRoadRoute,
  isDelayBatchable,
  prepRemainingMinutes,
  PROMISE_BUFFER_MIN,
  suggestStops,
  type LatLng,
} from '@/lib/batch';
import { randomUUID } from 'crypto';
import { revalidatePath } from 'next/cache';
import { priceTrip } from '@/lib/batchPricing';
import { getRestoCoordinates, isValidUUID } from '@/lib/validation';
import { readOwnerOrders } from '@/lib/ownerOrdersRead';
import {
  readBatchRecommendations,
  readLostBatchAlerts,
  readPendingReturnOrderIds,
  BATCH_ORDER_COLS,
  toBatchableOrder,
  type BatchRecommendationResult,
  type LostBatchAlert,
} from '@/lib/ownerAdvisoriesRead';
import {
  readOrderPickupCode,
  readRiderInfoById,
} from '@/lib/ownerOrderDetailsRead';
import { logger } from '@/lib/logger';
import {
  ORDER_NOT_RELEASED_ERROR,
  RETURN_FORCE_CLOSE_MINUTES,
  isReleasedForOwner,
} from '@/lib/cancellation';
import type { OwnerOrderRow } from '@/lib/ownerOrderColumns';
import { envInt } from '@/lib/envNumber';
import { executeRefund } from '@/lib/refundExecution';
import { runRefundRecovery } from '@/lib/refundRecovery';
import { scheduleRiderOrderPush } from '@/lib/riderPush';
import { ensureOrderRoutePolyline } from '@/lib/orderRoute';
import { fetchTripRouteCached, tripRouteKey } from '@/lib/tripRouteCache';
import { mintPickupCode } from '@/lib/pickupCode';
import { dissolveBatchForOrder } from '@/lib/batchDissolution';
import { calculateTripPayout } from '@/lib/riderPayout';
import {
  readOwnerDashboardSnapshot,
  type OwnerDashboardSnapshotData,
  type OwnerDashboardSnapshotOptions,
  type OwnerDashboardSnapshotResult,
} from '@/lib/ownerDashboardRead';
import {
  readAdminLayoutSnapshot,
  readAutoCompletedOrders,
  readConfirmedOrders,
  type AdminLayoutSnapshotData,
  type AdminLayoutSnapshotOptions,
  type AutoCompletedOrderRow,
} from '@/lib/adminLayoutRead';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import { computeSettlementBreakdown, hasSettlementActivity } from '@/lib/riderPayout';




export async function getRestaurantSettings() {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: 'Unauthorized' };

  const { data, error } = await supabaseAdmin
    .from('restaurant_settings')
    .select('*')
    .eq('id', 1)
    .single();

  if (error) {
    logger.error('Failed to fetch restaurant settings:', error);
    return { success: false, error: 'Database unreachable' };
  }

  return { success: true, data };
}

export async function toggleOnlineStatus(online: boolean) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  // Spec D1: app_settings.delivery_enabled is the single canonical on/off switch.
  // restaurant_settings.online_status is retired from app code (column kept).
  const { data, error } = await supabaseAdmin
    .from('app_settings')
    .update({ delivery_enabled: online, updated_at: new Date().toISOString() })
    .eq('id', 'global')
    .select()
    .single();

  if (error) return { success: false, error: error.message };

  revalidatePath('/');
  revalidatePath('/checkout');
  revalidatePath('/admin/orders');
  revalidatePath('/admin/reports');
  return { success: true, data };
}

export async function acceptOrder(orderId: string) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  if (!isValidUUID(orderId)) {
    return { success: false, error: 'Invalid order ID' };
  }

  // Fetch order
  const { data: order, error: fetchError } = await supabaseAdmin
    .from('orders')
    .select('id, order_status, lat, lng, total_amount, distance_km, duration_seconds, restaurant_id, created_at, paid_at, payment_method')
    .eq('id', orderId)
    .single();

  if (fetchError || !order) return { success: false, error: 'Order not found' };
  if (order.order_status !== 'confirmed') {
    return { success: false, error: 'Can only accept confirmed orders' };
  }

  // The order is released to the owner only after the customer's free-cancel
  // window (payment time for online, creation for COD). UI bypass must not
  // let staff start cooking inside the window.
  if (!isReleasedForOwner(order)) {
    return {
      success: false,
      error: ORDER_NOT_RELEASED_ERROR,
      code: 'ORDER_NOT_RELEASED' as const,
    };
  }

  // Fetch prep time setting
  const { data: settings } = await supabaseAdmin
    .from('restaurant_settings')
    .select('prep_time_minutes')
    .eq('id', 1)
    .single();

  const prepTimeMinutes = settings?.prep_time_minutes || 20;
  const now = new Date();
  const prepDeadline = new Date(now.getTime() + prepTimeMinutes * 60 * 1000);

  // Calculate distance/ETA for riders — BUG-060: stored fields first, never a
  // Google call on the accept click. Missing data falls back to the pure
  // haversine road estimate (advisory); dispatch/checkout still write
  // authoritative Google values later.
  let distanceKm: number | null = order.distance_km;
  let durationSeconds: number | null = order.duration_seconds;

  if ((distanceKm === null || durationSeconds === null) && order.lat != null && order.lng != null) {
    const est = estimateRoadRoute(getRestoCoordinates(), { lat: order.lat, lng: order.lng });
    if (distanceKm === null) distanceKm = est.distanceKm;
    if (durationSeconds === null) durationSeconds = Math.round(est.durationSeconds);
  }

  // BUG-031: never accept blind — without a distance the rider payout and
  // delivery radius checks are meaningless. Owner retries once routing works.
  if ((distanceKm === null || durationSeconds === null) && order.lat != null && order.lng != null) {
    return { success: false, error: 'Could not determine delivery distance — refresh and try again' };
  }

  const { data: updated, error: updateError } = await supabaseAdmin
    .from('orders')
    .update({
      order_status: 'preparing',
      accepted_at: now.toISOString(),
      prep_deadline: prepDeadline.toISOString(),
      distance_km: distanceKm,
      duration_seconds: durationSeconds,
      eta_minutes: durationSeconds ? calculateETA(durationSeconds, prepTimeMinutes) : null,
    })
    .eq('id', orderId)
    .eq('order_status', 'confirmed')
    .select()
    .single();

  if (updateError) return { success: false, error: updateError.message };
  if (!updated) return { success: false, error: 'Order state changed — refresh and try again' };

  try {
    const mintRes = await mintPickupCode(
      order.id,
      (order as { restaurant_id?: string | null }).restaurant_id ?? null,
    );
    if (!mintRes.success) {
      logger.error('[acceptOrder] mint pickup code failed:', mintRes.error);
    }
  } catch (err) {
    logger.error('[acceptOrder] mint pickup code threw:', err);
  }

  revalidatePath('/admin/orders');
  revalidatePath('/admin/reports');
  revalidatePath(`/track/order/${orderId}`);
  scheduleRiderOrderPush(orderId);
  return { success: true, data: updated };
}

export async function markFoodReady(orderId: string) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  if (!isValidUUID(orderId)) {
    return { success: false, error: 'Invalid order ID' };
  }

  const { data: order, error: fetchError } = await supabaseAdmin
    .from('orders')
    .select('id, order_status')
    .eq('id', orderId)
    .single();

  if (fetchError || !order) return { success: false, error: 'Order not found' };
  if (order.order_status !== 'preparing') {
    return { success: false, error: 'Can only mark preparing orders as ready' };
  }

  const { data: updated, error: updateError } = await supabaseAdmin
    .from('orders')
    .update({
      order_status: 'ready',
      food_ready_at: new Date().toISOString(),
    })
    .eq('id', orderId)
    .eq('order_status', 'preparing')
    .select()
    .single();

  if (updateError) return { success: false, error: updateError.message };
  if (!updated) {
    return { success: false, error: 'Order is no longer in preparing status' };
  }

  revalidatePath('/admin/orders');
  revalidatePath('/admin/reports');
  revalidatePath(`/track/order/${orderId}`);
  scheduleRiderOrderPush(orderId);
  return { success: true, data: updated };
}

export async function dispatchOrder(orderId: string) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  if (!isValidUUID(orderId)) {
    return { success: false, error: 'Invalid order ID' };
  }

  const { data: order, error: fetchError } = await supabaseAdmin
    .from('orders')
    .select('id, order_status, rider_id, batch_id, restaurant_id, lat, lng, duration_seconds')
    .eq('id', orderId)
    .single();

  if (fetchError || !order) return { success: false, error: 'Order not found' };
  if (order.order_status !== 'ready') {
    return { success: false, error: 'Can only dispatch ready orders' };
  }

  let stopIds: string[] = [orderId];
  let siblingOrder: { id: string; restaurant_id: string | null } | null = null;
  if (order.batch_id && order.rider_id) {
    const { data: rider } = await supabaseAdmin
      .from('riders')
      .select('name, is_online, is_active')
      .eq('id', order.rider_id)
      .single();

    if (!rider || rider.is_online !== true || rider.is_active === false) {
      return {
        success: false,
        error: 'Rider is offline or inactive — trip not dispatched',
        code: 'RIDER_OFFLINE',
        riderName: rider?.name || null,
      };
    }

    const { data: sibling } = await supabaseAdmin
      .from('orders')
      .select('id, order_status, restaurant_id')
      .eq('batch_id', order.batch_id)
      .neq('id', orderId)
      .single();

    if (!sibling) {
      return { success: false, error: 'Batch sibling is not ready — trip not dispatched' };
    }

    if (sibling.order_status === 'cancelled') {
      // BF-01 self-heal: a customer cancel dissolves the batch, but a stale
      // membership must not strand the survivor. Release it, then dispatch solo.
      const dissolve = await dissolveBatchForOrder(orderId, order.batch_id);
      if (!dissolve.success) {
        return { success: false, error: 'Could not release the cancelled batch — refresh and retry' };
      }
    } else if (sibling.order_status !== 'ready') {
      return { success: false, error: 'Batch sibling is not ready — trip not dispatched' };
    } else {
      stopIds = [orderId, sibling.id];
      siblingOrder = sibling;
    }
  }

  // Ensure code row exists for all stops (pre-deploy orders)
  for (const id of stopIds) {
    const { data: existingCode } = await supabaseAdmin
      .from('order_pickup_codes')
      .select('order_id')
      .eq('order_id', id)
      .maybeSingle();

    if (!existingCode) {
      const restId = id === orderId
        ? (order as { restaurant_id?: string | null }).restaurant_id ?? null
        : siblingOrder?.restaurant_id ?? null;
      await mintPickupCode(id, restId);
    }
  }

  const { data, error } = await supabaseAdmin.rpc('dispatch_pickup_order', {
    p_order_ids: stopIds,
    p_dispatched_by: 'owner',
  });

  if (error) {
    logger.error('[dispatchOrder] dispatch_pickup_order RPC failed:', error);
    return { success: false, error: 'Could not dispatch order' };
  }

  const missed = (data ?? []).filter((r) => !r.dispatched);
  if (missed.length > 0) {
    return { success: false, error: 'Order is not ready to dispatch' };
  }

  for (const id of stopIds) {
    revalidatePath(`/track/order/${id}`);
    await ensureOrderRoutePolyline(id);
  }

  revalidatePath('/admin/orders');
  revalidatePath('/admin/reports');

  return {
    success: true,
    dispatchedVia: (order.rider_id ? 'rider' : 'owner') as 'rider' | 'owner',
  };
}

export async function markDeliveredByOwner(orderId: string) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: 'Unauthorized' };

  if (!isValidUUID(orderId)) {
    return { success: false, error: 'Invalid order ID' };
  }

  const { data: order, error: fetchError } = await supabaseAdmin
    .from('orders')
    .select('id, order_status, rider_id, payment_method, payment_status')
    .eq('id', orderId)
    .single();

  if (fetchError || !order) return { success: false, error: 'Order not found' };
  // RIDER_SETTLES: earnings settlement lives in the rider's deliver_order RPC —
  // an owner must never close out a rider-assigned delivery from here.
  if (order.order_status !== 'out_for_delivery') {
    return { success: false, error: 'Only out-for-delivery orders can be marked delivered' };
  }
  if (order.rider_id !== null) {
    return {
      success: false,
      error: 'Rider completes delivery — use the rider app',
      code: 'RIDER_SETTLES' as const,
    };
  }

  const now = new Date().toISOString();
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({
      order_status: 'delivered' as const,
      delivered_at: now,
      payment_status: order.payment_method === 'cod' ? 'paid' : order.payment_status,
    })
    .eq('id', orderId)
    .eq('order_status', 'out_for_delivery')
    .is('rider_id', null)
    .select();

  if (error) return { success: false, error: error.message };
  if (!data || (Array.isArray(data) && data.length === 0)) {
    return { success: false, error: 'Order state changed — refresh' };
  }

  revalidatePath('/admin');
  revalidatePath('/admin/orders');
  revalidatePath('/admin/reports');
  revalidatePath(`/track/order/${orderId}`);
  return { success: true };
}

export async function ownerConfirmDelivery(orderId: string, reason: string) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  if (!isValidUUID(orderId)) {
    return { success: false, error: 'Invalid order ID' };
  }
  const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
  if (trimmedReason.length < 3 || trimmedReason.length > 500) {
    return { success: false, error: 'Give a short reason (3–500 characters) for the audit trail.' };
  }

  const { data: order, error: fetchError } = await supabaseAdmin
    .from('orders')
    .select('id, order_status, rider_id, rider_earning, distance_km, created_at, pickup_otp_verified_at, delivery_override_at, delivery_override_reason, delivery_override_by, batch_id, batch_index, lat, lng, payment_method')
    .eq('id', orderId)
    .single();

  if (fetchError || !order) return { success: false, error: 'Order not found' };
  if (order.order_status === 'delivered') {
    if (order.delivery_override_at) return { success: true };
    // Settled in an earlier attempt but the audit stamp write failed/crashed.
    const { error: stampError } = await supabaseAdmin
      .from('orders')
      .update({
        delivery_override_at: new Date().toISOString(),
        delivery_override_reason: trimmedReason,
        delivery_override_by: 'owner',
      })
      .eq('id', orderId)
      .is('delivery_override_at', null)
      .select();
    if (stampError) {
      return { success: false, error: 'Delivery succeeded, but the override audit stamp failed — retry once to record it.' };
    }
    revalidatePath('/admin/orders');
    return { success: true };
  }
  if (order.order_status !== 'out_for_delivery') {
    return { success: false, error: 'Only out-for-delivery orders can be overridden' };
  }
  if (order.rider_id === null) {
    return { success: false, error: 'Order has no rider — use the standard delivered button' };
  }
  if (!order.pickup_otp_verified_at) {
    return { success: false, error: 'Delivery proof missing: pickup code was not verified — override refused' };
  }

  if (order.batch_id && order.batch_index === 2) {
    const { data: firstStop } = await supabaseAdmin
      .from('orders')
      .select('order_status')
      .eq('batch_id', order.batch_id)
      .eq('batch_index', 1)
      .single();
    if (!firstStop || firstStop.order_status !== 'delivered') {
      return { success: false, error: 'Batch: deliver stop 1 first' };
    }
  }

  const payoutConfig = await getRiderPayoutConfig();
  const storedEarning = Number(order.rider_earning ?? 0);
  const deliveryEarning = storedEarning > 0
    ? storedEarning
    : (order.distance_km != null
        ? calculateTripPayout(order.distance_km, payoutConfig, {
            placedAt: order.created_at ?? undefined,
          }).total
        : null);
  if (deliveryEarning == null) {
    return { success: false, error: 'Delivery pay unavailable — ask the owner to re-dispatch this order' };
  }

  // Same settlement RPC as the rider path — credits and audit stamp happen atomically.
  const { error: deliverError } = await supabaseAdmin.rpc('deliver_order', {
    p_order_id: orderId,
    p_rider_id: order.rider_id,
    p_rider_earning: deliveryEarning,
    p_override_reason: trimmedReason,
    p_override_by: 'owner',
  });

  if (deliverError) {
    const isStateRefusal =
      deliverError.message === 'Order not found or delivery proof missing' ||
      deliverError.message === 'Delivery code required';
    return {
      success: false,
      error: isStateRefusal
        ? 'Delivery not recorded — order state or delivery proof changed. Refresh and try again.'
        : deliverError.message,
    };
  }

  revalidatePath('/admin/orders');
  revalidatePath('/admin/reports');
  revalidatePath(`/track/order/${orderId}`);
  return { success: true };
}

export async function bookForRapido(orderId: string) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: 'Unauthorized' };

  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };

  const { data: order, error: fetchError } = await supabaseAdmin
    .from('orders')
    .select('id, order_status, rider_id, rapido_booked_at')
    .eq('id', orderId)
    .single();

  if (fetchError || !order) return { success: false, error: 'Order not found' };
  if (order.rider_id !== null) {
    return { success: false, error: 'Cannot book for Rapido: order already has a rider assigned' };
  }
  if (order.rapido_booked_at !== null) {
    return { success: false, error: 'Order is already booked for Rapido' };
  }
  if (!['preparing', 'ready'].includes(order.order_status ?? '')) {
    return { success: false, error: 'Can only book Rapido for orders in preparing or ready state' };
  }

  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({ rapido_booked_at: new Date().toISOString() })
    .eq('id', orderId)
    .is('rider_id', null)
    .is('rapido_booked_at', null)
    .in('order_status', ['preparing', 'ready'])
    .select()
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!data) return { success: false, error: 'Order state changed — refresh and try again' };

  revalidatePath('/admin/orders');
  return { success: true, data };
}

export async function unbookRapido(orderId: string) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: 'Unauthorized' };

  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };

  const { data: order, error: fetchError } = await supabaseAdmin
    .from('orders')
    .select('id, order_status, rapido_booked_at')
    .eq('id', orderId)
    .single();

  if (fetchError || !order) return { success: false, error: 'Order not found' };

  const lockedStatuses = ['out_for_delivery', 'delivered', 'cancelled'];
  if (lockedStatuses.includes(order.order_status ?? '')) {
    return { success: false, error: 'Cannot unbook: order is already dispatched' };
  }

  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({ rapido_booked_at: null })
    .eq('id', orderId)
    .not('order_status', 'in', '("out_for_delivery","delivered","cancelled")')
    .select()
    .maybeSingle();

  if (error) return { success: false, error: error.message };
  if (!data) return { success: false, error: 'Order state changed — refresh and try again' };

  revalidatePath('/admin/orders');
  return { success: true, data };
}

export type { BatchRecommendationResult, LostBatchAlert } from '@/lib/ownerAdvisoriesRead';

/**
 * join_batch / join_batch_held_pair raise raw Postgres text (cap, offline
 * trigger, eligibility) that can carry UUIDs. Log the raw text server-side and
 * return a stable human string to the owner UI.
 */
function batchRpcError(context: string, raw: string): string {
  logger.error(`[${context}] batch RPC failed:`, raw);
  if (/batch cap/i.test(raw)) return 'That rider already has 2 active orders — finish one first.';
  if (/is offline/i.test(raw)) return 'The rider is offline. Merge when they are back online.';
  if (/not eligible/i.test(raw)) return 'This order can no longer be batched — refresh and pick another.';
  return 'Could not combine these orders — refresh and try again.';
}

/**
 * Phase 2 (batch delivery): suggest owner-confirmed combines.
 * For every `ready` + unassigned order (B-candidate), finds the best rider-held
 * anchor (A ∈ {preparing, ready}) via the batch engine. Advisory only —
 * combineAndDispatch re-validates everything server-side. Spec: batch_todo.md §9.1.
 */
export async function getBatchRecommendations(): Promise<{
  success: boolean;
  data?: BatchRecommendationResult[];
  error?: string;
}> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  return readBatchRecommendations((...args) => resolveBatchGate(...args));
}

/**
 * Phase 2 (batch delivery): owner one-tap combine.
 * Server-side re-validates every guard (never trusts the UI chip), fetches the
 * real 2-stop waypoint route (API failure BLOCKS combine — never batch on a
 * guess), prices the trip per §11, and joins atomically via join_batch.
 * Spec: batch_todo.md §9.1.
 */
export async function combineAndDispatch(orderAId: string, orderBId: string) {
  try {
    const auth = await verifyAdminSession();
    if (!auth.success) return { success: false, error: auth.error };

    if (!isValidUUID(orderAId) || !isValidUUID(orderBId)) {
      return { success: false, error: 'Invalid order ID' };
    }
    if (orderAId === orderBId) {
      return { success: false, error: 'Cannot batch an order with itself' };
    }

    let resto: LatLng;
    try {
      resto = getRestoCoordinates();
    } catch {
      return { success: false, error: 'Restaurant location is not configured' };
    }

    const { data: orderA } = await supabaseAdmin
      .from('orders')
      .select(BATCH_ORDER_COLS)
      .eq('id', orderAId)
      .single();

    if (!orderA) return { success: false, error: 'Order A not found' };

    const { data: orderB } = await supabaseAdmin
      .from('orders')
      .select(BATCH_ORDER_COLS)
      .eq('id', orderBId)
      .single();

    if (!orderB) return { success: false, error: 'Order B not found' };
    if (!orderA.rider_id) return { success: false, error: 'A not held by rider' };

    const { data: rider } = await supabaseAdmin
      .from('riders')
      .select('id, name, phone, current_location, is_online, is_active')
      .eq('id', orderA.rider_id)
      .single();

    if (!rider || rider.is_online !== true || rider.is_active === false) {
      return { success: false, error: 'Rider is offline or inactive' };
    }

    const batchableA = toBatchableOrder(orderA);
    const batchableB = toBatchableOrder(orderB);
    if (batchableA.batch_id !== null || batchableB.batch_id !== null) {
      return { success: false, error: 'Orders cannot be batched — already batched' };
    }
    if (batchableA.order_status !== 'preparing' && batchableA.order_status !== 'ready') {
      return { success: false, error: 'Order A must be preparing or ready' };
    }
    if (batchableB.order_status !== 'ready') {
      return { success: false, error: 'Order B must be ready' };
    }
    if (batchableA.lat === null || batchableA.lng === null || batchableB.lat === null || batchableB.lng === null) {
      return { success: false, error: 'Missing stop coordinates' };
    }

    // Stop order: nearer-to-resto first. F7: the SQL fixes batch_index 1→A, 2→B,
    // so the canonical A/B MUST BE the stop order (batch_index equals the stop order by construction (F7)).
    const [firstId, secondId] = suggestStops(batchableA, batchableB, resto);
    const orderAIdFinal = firstId;
    const orderBIdFinal = secondId;
    const first = firstId === orderA.id ? batchableA : batchableB;
    if (first.lat === null || first.lng === null) {
      return { success: false, error: 'Missing stop coordinates' };
    }
    const second = secondId === orderA.id ? batchableA : batchableB;
    if (second.lat === null || second.lng === null) {
      return { success: false, error: 'Missing stop coordinates' };
    }

    // Real 2-stop route validates the combine. Failure blocks.
    const firstLat = first.lat;
    const firstLng = first.lng;
    const secondLat = second.lat;
    const secondLng = second.lng;
    const tripRoute = await fetchTripRouteCached(
      tripRouteKey(resto, { lat: firstLat, lng: firstLng }, { lat: secondLat, lng: secondLng }),
      () => getGoogleMapsTripRouteData(
        resto.lat,
        resto.lng,
        firstLat,
        firstLng,
        secondLat,
        secondLng
      )
    );
    if (!tripRoute) {
      return { success: false, error: 'Route unavailable — combine blocked. Never batch on a guess.' };
    }

    const tripKm = tripRoute.distanceKm;
    let distA: number | null = orderA.distance_km;
    if (distA === null || !Number.isFinite(distA)) {
      const ra = await getGoogleMapsRouteData(resto.lat, resto.lng, batchableA.lat!, batchableA.lng!);
      distA = ra ? ra.distanceKm : null;
    }
    let distB: number | null = orderB.distance_km;
    if (distB === null || !Number.isFinite(distB)) {
      const rb = await getGoogleMapsRouteData(resto.lat, resto.lng, batchableB.lat!, batchableB.lng!);
      distB = rb ? rb.distanceKm : null;
    }
    if (distA === null || distB === null) {
      return { success: false, error: 'Could not determine delivery distance — refresh and try again' };
    }
    const distFirstLeg = firstId === orderA.id ? distA : distB;
    const distSecondLeg = firstId === orderA.id ? distB : distA;
    const isSecondA = secondId === orderA.id;
    const secondRow = isSecondA ? orderA : orderB;
    const secondStop = isSecondA ? batchableA : batchableB;
    let soloEtaSec: number | null = secondRow.duration_seconds;
    if (soloEtaSec === null || !Number.isFinite(soloEtaSec)) {
      const r2 = await getGoogleMapsRouteData(resto.lat, resto.lng, secondStop.lat!, secondStop.lng!);
      soloEtaSec = r2 ? r2.durationSeconds : null;
    }
    if (soloEtaSec === null || !Number.isFinite(soloEtaSec)) {
      return { success: false, error: 'Could not determine delivery distance — refresh and try again' };
    }
    const batchedEtaMin = tripRoute.durationSeconds / 60;
    const firstRow = firstId === orderA.id ? orderA : orderB;
    const prepRemFirst = prepRemainingMinutes(firstRow.prep_deadline, firstRow.order_status);
    const prepRemSecond = prepRemainingMinutes(secondRow.prep_deadline, secondRow.order_status);
    const soloEtaMin = soloEtaSec / 60;
    // F8: dispatch departs only when BOTH stops are ready — while stop-1 cooks,
    // stop-2's clock spends prepRemFirst before the route even starts.
    const batchedEtaMinEffective = batchedEtaMin + prepRemFirst;
    const promiseMin = prepRemSecond + soloEtaMin + PROMISE_BUFFER_MIN;
    if (!isDelayBatchable(batchedEtaMinEffective, soloEtaMin, promiseMin)) {
      return { success: false, error: 'Combine blocked: stop-2 would miss its promise' };
    }
    const payoutConfig = await getRiderPayoutConfig();
    const peakFirst = Number((firstRow as { rider_peak_pay?: number | null }).rider_peak_pay ?? 0);
    const peakSecond = Number((secondRow as { rider_peak_pay?: number | null }).rider_peak_pay ?? 0);
    const {
      feeA: feeFirst,
      feeB: feeSecond,
      basePayA: basePayFirst,
      returnPayA: returnPayFirst,
      basePayB: basePaySecond,
      returnPayB: returnPaySecond,
      tripDeadMiles: tripDead,
    } = priceTrip(distFirstLeg, distSecondLeg, payoutConfig, {
      peakPayA: peakFirst,
      peakPayB: peakSecond,
    });

    // Split: fee(stop) + trip dead miles ride on the final stop (settlement
    // convention: 2nd stop carries no separate pickup pay).
    const earningFirstStop = feeFirst;
    const earningSecondStop = feeSecond + tripDead;

    const batchId = randomUUID();
    const { error: rpcError } = await supabaseAdmin.rpc('join_batch', {
      p_batch_id: batchId,
      p_order_a_id: orderAIdFinal,
      p_order_b_id: orderBIdFinal,
      p_rider_id: rider.id,
      p_rider_phone: rider.phone || '',
      p_stop_order: [firstId, secondId],
      p_earning_a: earningFirstStop,
      p_earning_b: earningSecondStop,
      p_trip_km: tripKm,
      p_batched_eta_min_stop2: batchedEtaMinEffective,
      p_solo_eta_min_stop2: soloEtaMin,
      p_promise_min_stop2: promiseMin,
      p_trip_dead_miles: tripDead,
      p_created_by: 'admin',
      p_base_pay_a: basePayFirst,
      p_return_pay_a: returnPayFirst,
      p_base_pay_b: basePaySecond,
      p_return_pay_b: returnPaySecond,
    });

    if (rpcError) return { success: false, error: batchRpcError('combineAndDispatch', rpcError.message) };

    // F9: stop-2 customers must not keep the solo ETA (solo + 5) after the trip
    // was batched — align the display with the gate allowance (solo+10 basis,
    // here the full batched trip + buffer so the number is honest when F8 adds
    // prep wait).
    try {
      const { error: etaError } = await supabaseAdmin
        .from('orders')
        .update(
          { duration_seconds: Math.round(tripRoute.durationSeconds), eta_minutes: Math.ceil(batchedEtaMinEffective + PROMISE_BUFFER_MIN) },
          { count: 'exact' },
        )
        .eq('id', secondId)
        .in('order_status', ['preparing', 'ready']);
      if (etaError) {
        logger.error(`[combineAndDispatch] failed to rewrite stop-2 ETA for order ${secondId}:`, etaError);
      }
    } catch (err) {
      logger.error(`[combineAndDispatch] failed to rewrite stop-2 ETA for order ${secondId}:`, err);
    }

    revalidatePath('/admin/orders');
    revalidatePath('/admin/reports');
    return {
      success: true,
      data: {
        batchId,
        orderAId: orderA.id,
        orderBId: orderB.id,
        riderId: rider.id,
        riderName: rider.name || '',
        tripKm,
      },
    };
  } catch (err) {
    logger.error('[combineAndDispatch] failed:', err);
    return { success: false, error: 'Failed to combine orders' };
  }
}

/**
 * Post-hoc merge (B4): surface same-rider solo pairs that SHOULD be one trip.
 * Read-only advisory — polled on the dashboard cycle. Only
 * feasible alerts are surfaced. Rider online status is ignored per G1 (both
 * stops are already held); inactive riders are excluded.
 * Spec: BATCH-NIGHTLY-PROMPT.md Phase 2c.
 */
export async function getLostBatchAlerts(): Promise<{
  success: boolean;
  data?: LostBatchAlert[];
  error?: string;
}> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  return readLostBatchAlerts((...args) => resolveBatchGate(...args));
}

export type AutoCompletedOrder = AutoCompletedOrderRow;

export async function getAutoCompletedOrders(): Promise<AutoCompletedOrder[]> {
  try {
    const auth = await verifyAdminSession();
    if (!auth.success) return [];
    const res = await readAutoCompletedOrders();
    return res.success ? (res.data ?? []) : [];
  } catch {
    return [];
  }
}

/**
 * Post-hoc merge (B4): owner one-tap merge of a same-rider held pair.
 * Mirrors combineAndDispatch, except B is already rider-held: asserts the same
 * non-null rider_id on both orders, asserts rider is_active (online ignored
 * per G1), validates via the delay rule isDelayBatchable, and joins atomically via
 * join_batch_held_pair (whose SQL delay rule is the true second gate).
 */
export async function combineHeldPair(orderAId: string, orderBId: string) {
  try {
    const auth = await verifyAdminSession();
    if (!auth.success) return { success: false, error: auth.error };

    if (!isValidUUID(orderAId) || !isValidUUID(orderBId)) {
      return { success: false, error: 'Invalid order ID' };
    }
    if (orderAId === orderBId) {
      return { success: false, error: 'Cannot batch an order with itself' };
    }

    let resto: LatLng;
    try {
      resto = getRestoCoordinates();
    } catch {
      return { success: false, error: 'Restaurant location is not configured' };
    }

    const { data: orderA } = await supabaseAdmin
      .from('orders')
      .select(BATCH_ORDER_COLS)
      .eq('id', orderAId)
      .single();

    if (!orderA) return { success: false, error: 'Order A not found' };

    const { data: orderB } = await supabaseAdmin
      .from('orders')
      .select(BATCH_ORDER_COLS)
      .eq('id', orderBId)
      .single();

    if (!orderB) return { success: false, error: 'Order B not found' };
    if (!orderA.rider_id || orderA.rider_id !== orderB.rider_id) {
      return { success: false, error: 'Orders are held by different riders (use normal combine)' };
    }

    const { data: rider } = await supabaseAdmin
      .from('riders')
      .select('id, name, phone, current_location, is_online, is_active')
      .eq('id', orderA.rider_id)
      .single();

    if (!rider || rider.is_active === false) {
      return { success: false, error: 'Rider is inactive' };
    }

    // BF-02: mirrors trg_reject_offline_batch_assign — an offline rider can
    // never take the batch, so refuse up front with a human message.
    if (rider.is_online !== true) {
      return { success: false, error: 'Rider is offline — merge when they are back online' };
    }

    const batchableA = toBatchableOrder(orderA);
    const batchableB = toBatchableOrder(orderB);
    if (batchableA.batch_id !== null || batchableB.batch_id !== null) {
      return { success: false, error: 'Orders cannot be merged — already batched' };
    }
    if (batchableA.order_status !== 'preparing' && batchableA.order_status !== 'ready') {
      return { success: false, error: 'Order A must be preparing or ready' };
    }
    if (batchableB.order_status !== 'preparing' && batchableB.order_status !== 'ready') {
      return { success: false, error: 'Order B must be preparing or ready' };
    }
    if (batchableA.lat === null || batchableA.lng === null || batchableB.lat === null || batchableB.lng === null) {
      return { success: false, error: 'Missing stop coordinates' };
    }

    // Stop order: nearer-to-resto first. F7: the SQL fixes batch_index 1→A, 2→B,
    // so the canonical A/B MUST BE the stop order (batch_index equals the stop order by construction (F7)).
    const [firstId, secondId] = suggestStops(batchableA, batchableB, resto);
    const orderAIdFinal = firstId;
    const orderBIdFinal = secondId;
    const first = firstId === orderA.id ? batchableA : batchableB;
    if (first.lat === null || first.lng === null) {
      return { success: false, error: 'Missing stop coordinates' };
    }
    const second = secondId === orderA.id ? batchableA : batchableB;
    if (second.lat === null || second.lng === null) {
      return { success: false, error: 'Missing stop coordinates' };
    }

    // Real 2-stop route validates the merge. Failure blocks.
    const firstLat = first.lat;
    const firstLng = first.lng;
    const secondLat = second.lat;
    const secondLng = second.lng;
    const tripRoute = await fetchTripRouteCached(
      tripRouteKey(resto, { lat: firstLat, lng: firstLng }, { lat: secondLat, lng: secondLng }),
      () => getGoogleMapsTripRouteData(
        resto.lat,
        resto.lng,
        firstLat,
        firstLng,
        secondLat,
        secondLng
      )
    );
    if (!tripRoute) {
      return { success: false, error: 'Route unavailable — merge blocked. Never batch on a guess.' };
    }

    const tripKm = tripRoute.distanceKm;
    let distA: number | null = orderA.distance_km;
    if (distA === null || !Number.isFinite(distA)) {
      const ra = await getGoogleMapsRouteData(resto.lat, resto.lng, batchableA.lat!, batchableA.lng!);
      distA = ra ? ra.distanceKm : null;
    }
    let distB: number | null = orderB.distance_km;
    if (distB === null || !Number.isFinite(distB)) {
      const rb = await getGoogleMapsRouteData(resto.lat, resto.lng, batchableB.lat!, batchableB.lng!);
      distB = rb ? rb.distanceKm : null;
    }
    if (distA === null || distB === null) {
      return { success: false, error: 'Could not determine delivery distance — refresh and try again' };
    }
    const distFirstLeg = firstId === orderA.id ? distA : distB;
    const distSecondLeg = firstId === orderA.id ? distB : distA;
    const isSecondA = secondId === orderA.id;
    const secondRow = isSecondA ? orderA : orderB;
    const secondStop = isSecondA ? batchableA : batchableB;
    let soloEtaSec: number | null = secondRow.duration_seconds;
    if (soloEtaSec === null || !Number.isFinite(soloEtaSec)) {
      const r2 = await getGoogleMapsRouteData(resto.lat, resto.lng, secondStop.lat!, secondStop.lng!);
      soloEtaSec = r2 ? r2.durationSeconds : null;
    }
    if (soloEtaSec === null || !Number.isFinite(soloEtaSec)) {
      return { success: false, error: 'Could not determine delivery distance — refresh and try again' };
    }
    const batchedEtaMin = tripRoute.durationSeconds / 60;
    const firstRow = firstId === orderA.id ? orderA : orderB;
    const prepRemFirst = prepRemainingMinutes(firstRow.prep_deadline, firstRow.order_status);
    const prepRemSecond = prepRemainingMinutes(secondRow.prep_deadline, secondRow.order_status);
    const soloEtaMin = soloEtaSec / 60;
    // F8: dispatch departs only when BOTH stops are ready — while stop-1 cooks,
    // stop-2's clock spends prepRemFirst before the route even starts.
    const batchedEtaMinEffective = batchedEtaMin + prepRemFirst;
    const promiseMin = prepRemSecond + soloEtaMin + PROMISE_BUFFER_MIN;
    if (!isDelayBatchable(batchedEtaMinEffective, soloEtaMin, promiseMin)) {
      return { success: false, error: 'Merge blocked: stop-2 would miss its promise' };
    }
    const payoutConfig = await getRiderPayoutConfig();
    const peakFirst = Number((firstRow as { rider_peak_pay?: number | null }).rider_peak_pay ?? 0);
    const peakSecond = Number((secondRow as { rider_peak_pay?: number | null }).rider_peak_pay ?? 0);
    const {
      feeA: feeFirst,
      feeB: feeSecond,
      basePayA: basePayFirst,
      returnPayA: returnPayFirst,
      basePayB: basePaySecond,
      returnPayB: returnPaySecond,
      tripDeadMiles: tripDead,
    } = priceTrip(distFirstLeg, distSecondLeg, payoutConfig, {
      peakPayA: peakFirst,
      peakPayB: peakSecond,
    });
    // Split: fee(stop) + trip dead miles ride on the final stop (settlement
    // convention: 2nd stop carries no separate pickup pay).
    const earningFirstStop = feeFirst;
    const earningSecondStop = feeSecond + tripDead;

    const batchId = randomUUID();
    const { error: rpcError } = await supabaseAdmin.rpc('join_batch_held_pair', {
      p_batch_id: batchId,
      p_order_a_id: orderAIdFinal,
      p_order_b_id: orderBIdFinal,
      p_rider_id: rider.id,
      p_rider_phone: rider.phone || '',
      p_stop_order: [firstId, secondId],
      p_earning_a: earningFirstStop,
      p_earning_b: earningSecondStop,
      p_trip_km: tripKm,
      p_batched_eta_min_stop2: batchedEtaMinEffective,
      p_solo_eta_min_stop2: soloEtaMin,
      p_promise_min_stop2: promiseMin,
      p_trip_dead_miles: tripDead,
      p_created_by: 'admin',
      p_base_pay_a: basePayFirst,
      p_return_pay_a: returnPayFirst,
      p_base_pay_b: basePaySecond,
      p_return_pay_b: returnPaySecond,
    });

    if (rpcError) return { success: false, error: batchRpcError('combineHeldPair', rpcError.message) };

    // F9: stop-2 customers must not keep the solo ETA (solo + 5) after the trip
    // was batched — align the display with the gate allowance (solo+10 basis,
    // here the full batched trip + buffer so the number is honest when F8 adds
    // prep wait).
    try {
      const { error: etaError } = await supabaseAdmin
        .from('orders')
        .update(
          { duration_seconds: Math.round(tripRoute.durationSeconds), eta_minutes: Math.ceil(batchedEtaMinEffective + PROMISE_BUFFER_MIN) },
          { count: 'exact' },
        )
        .eq('id', secondId)
        .in('order_status', ['preparing', 'ready']);
      if (etaError) {
        logger.error(`[combineHeldPair] failed to rewrite stop-2 ETA for order ${secondId}:`, etaError);
      }
    } catch (err) {
      logger.error(`[combineHeldPair] failed to rewrite stop-2 ETA for order ${secondId}:`, err);
    }

    revalidatePath('/admin/orders');
    revalidatePath('/admin/reports');
    return {
      success: true,
      data: {
        batchId,
        orderAId: orderA.id,
        orderBId: orderB.id,
        riderId: rider.id,
        riderName: rider.name || '',
        tripKm,
      },
    };
  } catch (err) {
    logger.error('[combineHeldPair] failed:', err);
    return { success: false, error: 'Failed to merge orders' };
  }
}

export async function initiateRefund(orderId: string, amountOverride?: number) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  try {
    return await executeRefund(orderId, amountOverride);
  } catch (err) {
    logger.error('[initiateRefund] Unexpected error:', err);
    return { success: false, error: 'Internal Server Error' };
  }
}
export async function recoverStuckRefunds(): Promise<{ success: boolean; error?: string; recovered?: number; reverted?: number; autoRefunded?: number; failed?: number }> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };
  return runRefundRecovery();
}

export async function updateAutoRejectMinutes(minutes: number) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  if (typeof minutes !== 'number' || !Number.isInteger(minutes) || minutes < 10 || minutes > 120) {
    return { success: false, error: 'Auto-reject window must be a whole number between 10 and 120 minutes.' };
  }

  const { error } = await supabaseAdmin
    .from('restaurant_settings')
    .update({ auto_reject_minutes: minutes, updated_at: new Date().toISOString() })
    .eq('id', 1);

  if (error) return { success: false, error: error.message };
  revalidatePath('/admin/settings');
  revalidatePath('/admin/orders');
  return { success: true };
}

type NonNegativeRestaurantSettingColumn = 'cancellation_fee' | 'min_order_amount';

async function updateNumericRestaurantSetting(
  column: NonNegativeRestaurantSettingColumn,
  value: number,
  invalidError: string,
  saveError: string,
): Promise<{ success: boolean; error?: string }> {
  const auth = await verifyAdminSession();
  if (!auth.success || auth.session?.role !== 'admin') {
    return { success: false, error: 'Unauthorized' };
  }
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 9_999_999) {
    return { success: false, error: invalidError };
  }
  const payload = {
    ...(column === 'cancellation_fee' ? { cancellation_fee: parsed } : { min_order_amount: parsed }),
    updated_at: new Date().toISOString(),
  };
  const { error } = await supabaseAdmin
    .from('restaurant_settings')
    .update(payload)
    .eq('id', 1);
  if (error) {
    logger.error(`${saveError}:`, error);
    return { success: false, error: saveError };
  }
  revalidatePath('/admin/settings');
  revalidatePath('/admin/orders');
  revalidatePath('/checkout');
  return { success: true };
}

export async function updateCancellationFee(fee: number) {
  return updateNumericRestaurantSetting(
    'cancellation_fee',
    fee,
    'Invalid cancellation fee',
    'Failed to save cancellation fee',
  );
}

export async function updateMinOrderAmount(minAmount: number) {
  return updateNumericRestaurantSetting(
    'min_order_amount',
    minAmount,
    'Invalid minimum order value',
    'Failed to save minimum order value',
  );
}

const OPERATING_HOURS_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export async function updateOperatingHours(
  openTime: string | null,
  closeTime: string | null,
): Promise<{ success: boolean; error?: string }> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  const open = openTime?.trim() === '' ? null : openTime;
  const close = closeTime?.trim() === '' ? null : closeTime;

  if ((open === null) !== (close === null)) {
    return { success: false, error: 'Both opening and closing times are required together (or leave both blank).' };
  }
  if (open !== null && close !== null) {
    if (!OPERATING_HOURS_RE.test(open) || !OPERATING_HOURS_RE.test(close)) {
      return { success: false, error: 'Operating hours must use the 24-hour HH:MM format.' };
    }
    if (open === close) {
      return { success: false, error: 'Opening and closing times cannot be identical.' };
    }
  }

  const { error } = await supabaseAdmin
    .from('restaurant_settings')
    .update({ open_time: open, close_time: close, updated_at: new Date().toISOString() })
    .eq('id', 1);

  if (error) return { success: false, error: error.message };
  revalidatePath('/admin/settings');
  revalidatePath('/checkout');
  return { success: true };
}

export async function updatePrepTime(minutes: number) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  if (typeof minutes !== 'number' || isNaN(minutes) || minutes < 5 || minutes > 120) {
    return { success: false, error: 'Prep time must be between 5 and 120 minutes.' };
  }

  const { error } = await supabaseAdmin
    .from('restaurant_settings')
    .update({ prep_time_minutes: minutes, updated_at: new Date().toISOString() })
    .eq('id', 1);

  if (error) return { success: false, error: error.message };
  revalidatePath('/admin/orders');
  revalidatePath('/admin/reports');
  return { success: true };
}

export type {
  OwnerDashboardSnapshotData,
  OwnerDashboardSnapshotOptions,
  OwnerDashboardSnapshotResult,
};

/**
 * Consolidated orders-dashboard read: one admin session check, then all
 * independent reads (orders, recommendations, lost-batch alerts, pending
 * returns, plan usage) run in parallel.
 */
export async function getOwnerDashboardSnapshot(
  options: OwnerDashboardSnapshotOptions = {},
): Promise<OwnerDashboardSnapshotResult> {
  try {
    const auth = await verifyAdminSession();
    if (!auth.success) return { success: false, error: auth.error ?? 'Unauthorized' };
    return await readOwnerDashboardSnapshot(options);
  } catch (err) {
    logger.error('[getOwnerDashboardSnapshot] failed:', err);
    return { success: false, error: 'Failed to load dashboard snapshot' };
  }
}

export async function getOrdersForOwner(
  statusFilter?: string,
  query?: string,
  updatedSince?: string,
): Promise<{ success: boolean; data?: OwnerOrderRow[]; error?: string }> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  return readOwnerOrders({ statusFilter, query, updatedSince });
}

export async function getConfirmedOrders(): Promise<{
  success: boolean;
  data?: OwnerOrderRow[];
  error?: string;
  freeWindowSeconds?: number;
}> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  return readConfirmedOrders();
}

export type { AdminLayoutSnapshotData, AdminLayoutSnapshotOptions };

/**
 * Consolidated admin-layout read: one admin session check, then delivery
 * setting, confirmed orders, today's cancelled orders, and auto-completed
 * orders run in parallel.
 */
export async function getAdminLayoutSnapshot(
  options: AdminLayoutSnapshotOptions = {},
): Promise<{ success: boolean; data?: AdminLayoutSnapshotData; error?: string }> {
  try {
    const auth = await verifyAdminSession();
    if (!auth.success) return { success: false, error: auth.error ?? 'Unauthorized' };
    return await readAdminLayoutSnapshot(options);
  } catch (err) {
    logger.error('[getAdminLayoutSnapshot] failed:', err);
    return { success: false, error: 'Failed to load admin layout snapshot' };
  }
}

export async function getWeeklyRiderPayouts() {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  // Calculate Monday 00:00 IST of current calendar week
  const now = new Date();
  const indiaTime = new Date(now.getTime() + 5.5 * 60 * 60 * 1000);
  const dayOfWeek = indiaTime.getUTCDay();
  const daysSinceMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
  const mondayIndia = new Date(indiaTime);
  mondayIndia.setUTCDate(mondayIndia.getUTCDate() - daysSinceMonday);
  const mondayYyyy = mondayIndia.getUTCFullYear();
  const mondayMm = String(mondayIndia.getUTCMonth() + 1).padStart(2, '0');
  const mondayDd = String(mondayIndia.getUTCDate()).padStart(2, '0');
  const mondayIso = new Date(`${mondayYyyy}-${mondayMm}-${mondayDd}T00:00:00+05:30`).toISOString();

  const { data: orders, error: ordersError } = await supabaseAdmin
    .from('orders')
    .select('rider_id, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay, distance_km, delivered_at, batch_id')
    .is('deleted_at', null)
    .eq('order_status', 'delivered')
    .not('rider_id', 'is', null)
    .gte('delivered_at', mondayIso)
    .order('delivered_at', { ascending: true });

  if (ordersError) {
    logger.error('[OwnerActions] weekly payouts delivered query failed', ordersError);
    return { success: false, error: 'Could not load rider payouts' };
  }

  const [cancelledRes, returnsRes, unappliedPenaltiesRes, payoutConfig] = await Promise.all([
    supabaseAdmin
      .from('orders')
      .select('rider_id, rider_earning')
      .is('deleted_at', null)
      .eq('order_status', 'cancelled')
      .not('rider_id', 'is', null)
      .not('cancellation_stage', 'is', null)
      .gte('updated_at', mondayIso)
      .lte('updated_at', new Date().toISOString()),
    supabaseAdmin
      .from('order_returns')
      .select('rider_id, status, return_leg_earning, penalty_amount')
      .in('status', ['returned', 'force_closed'])
      .gte('confirmed_at', mondayIso),
    // Penalties are rider-wide, not week-scoped: every unapplied penalty is
    // deducted by the next settlement (see settle_rider_week_with_penalties).
    supabaseAdmin
      .from('order_returns')
      .select('rider_id, penalty_amount')
      .gt('penalty_amount', 0)
      .is('penalty_applied_at', null),
    getRiderPayoutConfig(),
  ]);

  if (cancelledRes.error) {
    logger.error('[OwnerActions] weekly payouts cancelled query failed', cancelledRes.error);
    return { success: false, error: 'Could not load rider payouts' };
  }
  if (returnsRes.error) {
    logger.error('[OwnerActions] weekly payouts returns query failed', returnsRes.error);
    return { success: false, error: 'Could not load rider payouts' };
  }
  if (unappliedPenaltiesRes.error) {
    logger.error('[OwnerActions] weekly payouts unapplied penalties query failed', unappliedPenaltiesRes.error);
    return { success: false, error: 'Could not load rider payouts' };
  }

  const weekStartDate = `${mondayYyyy}-${mondayMm}-${mondayDd}`;
  const { data: settlements, error: settlementsError } = await supabaseAdmin
    .from('rider_settlements')
    .select('id, rider_id, total_amount, total_earnings, settled_at')
    .eq('week_start', weekStartDate);

  if (settlementsError) {
    logger.error('[OwnerActions] weekly payouts settlements query failed', settlementsError);
    return { success: false, error: 'Could not load rider payouts' };
  }

  // Penalties live on order_returns; the applied marker says which settlement
  // deducted them. Reading them back lets the owner reconcile cash paid with
  // earnings and deductions, including penalties confirmed in an earlier week.
  const settlementIds = (settlements ?? [])
    .map((s) => s.id)
    .filter((id): id is string => typeof id === 'string');
  const penaltiesAppliedBySettlement = new Map<string, number>();
  if (settlementIds.length > 0) {
    const { data: appliedPenalties, error: appliedPenaltiesError } = await supabaseAdmin
      .from('order_returns')
      .select('penalty_applied_settlement_id, penalty_amount')
      .in('penalty_applied_settlement_id', settlementIds);

    if (appliedPenaltiesError) {
      logger.error('[OwnerActions] weekly payouts applied penalties query failed', appliedPenaltiesError);
      return { success: false, error: 'Could not load rider payouts' };
    }

    for (const penalty of appliedPenalties ?? []) {
      const settlementId = penalty.penalty_applied_settlement_id;
      if (!settlementId) continue;
      penaltiesAppliedBySettlement.set(
        settlementId,
        (penaltiesAppliedBySettlement.get(settlementId) ?? 0) + Number(penalty.penalty_amount ?? 0),
      );
    }
  }

  // Group delivered by rider
  const riderMap = new Map<string, {
    deliveries: number;
    deliveryFees: number;
    pickupPay: number;
    earnings: number;
  }>();

  for (const order of orders || []) {
    if (!order.rider_id) continue;
    let rider = riderMap.get(order.rider_id);
    if (!rider) {
      rider = { deliveries: 0, deliveryFees: 0, pickupPay: 0, earnings: 0 };
      riderMap.set(order.rider_id, rider);
    }

    rider.deliveries += 1;
    rider.earnings += order.rider_earning || 0;
    rider.deliveryFees += order.rider_earning || 0;
    rider.pickupPay += 0;
  }

  const cancelledByRider = new Map<string, Array<{ rider_earning: number | null }>>();
  for (const o of cancelledRes.data ?? []) {
    if (!o.rider_id) continue;
    const list = cancelledByRider.get(o.rider_id) ?? [];
    list.push({ rider_earning: o.rider_earning });
    cancelledByRider.set(o.rider_id, list);
  }

  const returnsByRider = new Map<string, Array<{
    status: string | null;
    return_leg_earning: number | null;
    penalty_amount: number | null;
  }>>();
  for (const r of returnsRes.data ?? []) {
    if (!r.rider_id) continue;
    const list = returnsByRider.get(r.rider_id) ?? [];
    list.push({
      status: r.status,
      return_leg_earning: r.return_leg_earning,
      penalty_amount: r.penalty_amount,
    });
    returnsByRider.set(r.rider_id, list);
  }

  const unappliedPenaltiesByRider = new Map<string, Array<{ penalty_amount: number | null }>>();
  for (const p of unappliedPenaltiesRes.data ?? []) {
    if (!p.rider_id) continue;
    const list = unappliedPenaltiesByRider.get(p.rider_id) ?? [];
    list.push({ penalty_amount: p.penalty_amount });
    unappliedPenaltiesByRider.set(p.rider_id, list);
  }

  const settlementMap = new Map(
    (settlements ?? []).map((s) => [
      s.rider_id,
      {
        id: s.id,
        totalAmount: Number(s.total_amount ?? 0),
        totalEarnings: Number(s.total_earnings ?? 0),
        settledAt: s.settled_at ?? null,
      },
    ]),
  );

  const allRiderIds = new Set([
    ...riderMap.keys(),
    ...cancelledByRider.keys(),
    ...returnsByRider.keys(),
    ...unappliedPenaltiesByRider.keys(),
    // Keep a rider settled this week visible even when the settlement was
    // penalty-only and no earnings/returns remain in the live window.
    ...settlementMap.keys(),
  ]);

  if (allRiderIds.size === 0) return { success: true, data: [] };

  // Fetch rider names and carried debt
  const { data: riders, error: ridersError } = await supabaseAdmin
    .from('riders')
    .select('id, name, phone, is_online, outstanding_penalty_debt')
    .in('id', Array.from(allRiderIds));

  if (ridersError) {
    logger.error('[OwnerActions] weekly payouts rider lookup failed', ridersError);
    return { success: false, error: 'Could not load rider payouts' };
  }

  const riderLookup = new Map((riders || []).map(r => [r.id, r]));

  const payouts = await Promise.all(
    Array.from(allRiderIds).map(async (riderId) => {
      const stats = riderMap.get(riderId) ?? { deliveries: 0, deliveryFees: 0, pickupPay: 0 };
      const riderInfo = riderLookup.get(riderId);
      const riderDelivered = (orders ?? []).filter((o) => o.rider_id === riderId);
      const riderCancelled = cancelledByRider.get(riderId) ?? [];
      const riderReturns = returnsByRider.get(riderId) ?? [];
      const breakdown = computeSettlementBreakdown(
        riderDelivered,
        riderCancelled,
        riderReturns,
        payoutConfig,
      );
      const weekTotalDue = breakdown.netTotal;
      const penaltyTotal = breakdown.penaltyTotal;
      const grossEarnings =
        breakdown.deliveredEarnings +
        breakdown.cancelledLegEarnings +
        breakdown.returnLegEarnings;
      const riderUnappliedPenalties = unappliedPenaltiesByRider.get(riderId) ?? [];
      const unappliedPenaltyTotal = riderUnappliedPenalties.reduce(
        (sum, p) => sum + Number(p.penalty_amount ?? 0),
        0,
      );
      // Unapplied penalties make a penalty-only or owed week settleable even
      // when no cash is due (issue #14 / ADR-0002 D2).
      const payableActivity = hasSettlementActivity(
        riderDelivered,
        riderCancelled,
        riderReturns,
        riderUnappliedPenalties,
      );
      const settlement = settlementMap.get(riderId);
      const settledAmount = settlement?.totalAmount ?? 0;
      // A settlement row plus no unapplied penalties and no new earnings means
      // this week is settled — including owed weeks where cash paid was ₹0 and
      // the shortfall moved to carried debt.
      const isSettled =
        settlement != null &&
        unappliedPenaltyTotal <= 0 &&
        grossEarnings <= settlement.totalEarnings + 0.01;
      const balance = isSettled ? 0 : weekTotalDue - settledAmount;
      // Penalties actually deducted by this week's settlement (not merely the
      // returns confirmed this week — a penalty may be applied weeks later).
      const penaltiesApplied = settlement
        ? penaltiesAppliedBySettlement.get(settlement.id) ?? 0
        : 0;
      // Cash paid + applied penalties subtracted from the settlement's stored
      // earnings: positive means carried debt was absorbed, negative means the
      // settlement created debt (shortfall carried forward).
      const debtAbsorbed = settlement
        ? (Math.round((settlement.totalEarnings - penaltiesApplied - settledAmount) * 100) / 100 || 0)
        : 0;
      return {
        riderId,
        riderName: riderInfo?.name || 'Unknown',
        riderPhone: riderInfo?.phone || '',
        isOnline: riderInfo?.is_online ?? null,
        weekDeliveries: stats.deliveries,
        weekDeliveryFees: breakdown.deliveredEarnings,
        deliveredEarnings: breakdown.deliveredEarnings,
        deliveredBasePay: breakdown.deliveredBasePay,
        deliveredReturnPay: breakdown.deliveredReturnPay,
        deliveredPeakPay: breakdown.deliveredPeakPay,
        cancelledLegEarnings: breakdown.cancelledLegEarnings,
        returnLegEarnings: breakdown.returnLegEarnings,
        weekPickupPay: stats.pickupPay,
        weekBonus: 0,
        weekTotalDue,
        grossEarnings,
        penaltyTotal,
        penaltiesApplied,
        debtAbsorbed,
        unappliedPenaltyTotal,
        outstandingPenaltyDebt: Number(riderInfo?.outstanding_penalty_debt ?? 0),
        settledAmount,
        cashPaid: settledAmount,
        hasSettlement: settlement != null,
        settledAt: settlement?.settledAt ?? null,
        balance,
        isSettled,
        hasPayableActivity: payableActivity,
      };
    }),
  );

  payouts.sort((a, b) => b.weekTotalDue - a.weekTotalDue);
  return { success: true, data: payouts };
}

export async function getRiderInfoById(riderId: string): Promise<{ name: string; phone: string; is_online: boolean | null } | null> {
  const auth = await verifyAdminSession();
  if (!auth.success) return null;
  return readRiderInfoById(riderId);
}

export async function getOrderPickupCode(orderId: string) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };
  return readOrderPickupCode(orderId);
}

/**
 * Part C: order ids with a pending food-return, so the owner dashboard can
 * surface the return controls on the right cards.
 */
export async function getPendingReturnOrderIds(): Promise<{ success: boolean; data?: string[]; error?: string }> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };
  return readPendingReturnOrderIds();
}

/**
 * Part C: owner confirms the rider handed the cancelled food back. Closes the
 * pending return so the rider can take new work again.
 */
export async function confirmFoodReturn(
  orderId: string,
  opts: { withPenalty?: boolean; penaltyReason?: string; penaltyAmount?: number } = {},
) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  if (opts.withPenalty && (opts.penaltyReason ?? '').trim().length < 3) {
    return { success: false, error: 'Penalty reason is required' };
  }
  try {
    const { data, error } = await supabaseAdmin
      .from('order_returns')
      .select('id, status, return_leg_earning, rider_id')
      .eq('order_id', orderId)
      .single();
    if (error || !data) return { success: false, error: 'No return found for this order' };
    if ((data as { status: string }).status !== 'pending') return { success: true };

    const nowIso = new Date().toISOString();
    const patch: Record<string, unknown> = {
      status: 'returned',
      confirmed_by: 'owner',
      confirmed_at: nowIso,
    };

    if (opts.withPenalty) {
      const { data: orderRow } = await supabaseAdmin
        .from('orders')
        .select('cancellation_refund_amount')
        .eq('id', orderId)
        .single();
      const capRaw = (orderRow as { cancellation_refund_amount?: unknown } | null)?.cancellation_refund_amount;
      const capNum = Number(capRaw);
      const cap = Number.isFinite(capNum) ? Math.max(0, capNum) : 0;
      const requested = opts.penaltyAmount ?? cap;
      const penalty = Math.max(0, Math.min(Number.isFinite(requested) ? requested : cap, cap));
      patch.penalty_amount = penalty;
      patch.penalty_reason = (opts.penaltyReason ?? '').trim();
      // A new penalty must start unapplied so the settlement engine deducts it
      // exactly once (see settle_rider_week_with_penalties).
      patch.penalty_applied_at = null;
      patch.penalty_applied_settlement_id = null;
      const riderId = (data as { rider_id: string | null }).rider_id;
      if (riderId) {
        const current = await getRiderPenaltyCount(riderId);
        const next = current + 1;
        await supabaseAdmin.from('riders').update({ penalty_count: next }).eq('id', riderId);
        await enforcePenaltySuspension(riderId);
      }
    }

    const { error: updateError } = await supabaseAdmin
      .from('order_returns')
      .update(patch)
      .eq('order_id', orderId)
      .eq('status', 'pending');
    if (updateError) return { success: false, error: updateError.message };

    revalidatePath('/admin/orders');
    return { success: true };
  } catch (err) {
    logger.error('[confirmFoodReturn] failed:', err);
    return { success: false, error: 'Failed to confirm food return' };
  }
}

/**
 * Part C: owner force-closes a return the rider never completed, but only once
 * RETURN_FORCE_CLOSE_MINUTES have elapsed since the return was created.
 */
export async function forceCloseReturn(
  orderId: string,
  opts: { reason?: string; evidenceUrl?: string; deductFoodCost?: boolean } = {},
) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  if ((opts.reason ?? '').trim().length < 3) {
    return { success: false, error: 'Reason is required to force-close' };
  }
  try {
    const { data, error } = await supabaseAdmin
      .from('order_returns')
      .select('id, status, created_at, return_leg_earning, rider_id')
      .eq('order_id', orderId)
      .single();
    if (error || !data) return { success: false, error: 'No return found for this order' };
    if ((data as { status: string }).status !== 'pending') return { success: true };

    const ageMin = (Date.now() - new Date((data as { created_at: string }).created_at).getTime()) / 60_000;
    if (!Number.isFinite(ageMin) || ageMin < RETURN_FORCE_CLOSE_MINUTES) {
      return { success: false, error: `You can force-close after ${RETURN_FORCE_CLOSE_MINUTES} minutes` };
    }

    let penalty = 0;
    if (opts.deductFoodCost) {
      const { data: orderRow } = await supabaseAdmin
        .from('orders')
        .select('cancellation_refund_amount')
        .eq('id', orderId)
        .single();
      const raw = (orderRow as { cancellation_refund_amount?: unknown } | null)?.cancellation_refund_amount;
      const n = Number(raw);
      penalty = Number.isFinite(n) ? Math.max(0, n) : 0;
    }

    const reason = (opts.reason ?? '').trim();
    const nowIso = new Date().toISOString();
    const { error: updateError } = await supabaseAdmin
      .from('order_returns')
      .update({
        status: 'force_closed',
        confirmed_by: 'owner_force',
        confirmed_at: nowIso,
        force_closed_at: nowIso,
        force_close_reason: reason,
        evidence_url: opts.evidenceUrl?.trim() || null,
        penalty_amount: penalty,
        penalty_reason: penalty > 0 ? `Force-closed without handback: ${reason}` : null,
        // A new penalty must start unapplied so the settlement engine deducts
        // it exactly once (see settle_rider_week_with_penalties).
        penalty_applied_at: null,
        penalty_applied_settlement_id: null,
      })
      .eq('order_id', orderId)
      .eq('status', 'pending');
    if (updateError) return { success: false, error: updateError.message };

    const riderId = (data as { rider_id: string | null }).rider_id;
    if (riderId) {
      const current = await getRiderPenaltyCount(riderId);
      const next = current + 1;
      await supabaseAdmin.from('riders').update({ penalty_count: next }).eq('id', riderId);
      await enforcePenaltySuspension(riderId);
    }

    revalidatePath('/admin/orders');
    return { success: true };
  } catch (err) {
    logger.error('[forceCloseReturn] failed:', err);
    return { success: false, error: 'Failed to force-close return' };
  }
}

const RETURN_PENALTY_SUSPEND_THRESHOLD = envInt('RETURN_PENALTY_SUSPEND_THRESHOLD', 3);

async function getRiderPenaltyCount(riderId: string): Promise<number> {
  try {
    const { data } = await supabaseAdmin.from('riders').select('penalty_count').eq('id', riderId).single();
    return Number((data as { penalty_count?: unknown } | null)?.penalty_count ?? 0);
  } catch {
    return 0;
  }
}

async function enforcePenaltySuspension(riderId: string): Promise<void> {
  try {
    const count = await getRiderPenaltyCount(riderId);
    if (count >= RETURN_PENALTY_SUSPEND_THRESHOLD) {
      const { error } = await supabaseAdmin
        .from('riders')
        .update({ is_active: false, is_online: false })
        .eq('id', riderId);
      if (error) logger.error('[enforcePenaltySuspension] failed:', error);
    }
  } catch (err) {
    logger.warn('[enforcePenaltySuspension] failed:', err);
  }
}

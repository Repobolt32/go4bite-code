import { isOrderStale } from '@/lib/orderStaleness';
import { isRiderLocationFresh, type LatLng, type RiderLocationSnapshot } from '@/lib/automaticBatch';
import type { SecondOrderOrderRow } from '@/lib/secondOrderOffer';

export const BATCH_HOLD_SECONDS = 300;
export const BATCH_HOLD_PREP_WINDOW_MINUTES = 5;
export const BATCH_HOLD_ARRIVAL_RADIUS_METERS = 200;
export const BATCH_HOLD_LOCATION_MAX_AGE_MS = 60_000;
export const BATCH_HOLD_KITCHEN_WAIT_MINUTES = 5;

export const BATCH_HOLD_LOCKED_PICKUP_MESSAGE =
  'Waiting for restaurant — pickup unlocks when both orders are ready or the hold ends.';
export const BATCH_HOLD_WAIT_NOTICE = 'Up to 5 minutes of kitchen waiting';

export const BATCH_HOLD_REFUSAL_MESSAGES: Record<string, string> = {
  hold_active: 'This trip is waiting for the restaurant hold to finish.',
  not_at_restaurant: 'Mark yourself arrived at the restaurant first.',
  too_far: 'You must be at the restaurant (within 200 m) to mark arrival.',
  missing_location: 'Location unavailable — enable GPS and try again.',
  stale_location: 'Your location is stale. Refresh location and try again.',
  stale_order: 'One of these orders is too old for automatic batching.',
  suppressed: 'Automatic batching is not available for this trip.',
  invalid_state: 'The kitchen is not within the last 5 minutes of the estimate.',
  batching_disabled: 'Automatic batching is turned off.',
  not_found: 'Order not found.',
  not_assigned: 'This order is no longer assigned to you.',
  pickup_started: 'Pickup has already started for this order.',
  rider_not_found: 'Rider not found.',
  restaurant_unavailable: 'Restaurant location unavailable.',
};

export function holdRefusalMessage(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return BATCH_HOLD_REFUSAL_MESSAGES[reason] ?? null;
}

export function haversineMeters(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(a.lat - b.lat);
  const dLng = toRad(a.lng - b.lng);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

function finitePoint(lat: unknown, lng: unknown): { lat: number; lng: number } | null {
  const latN = typeof lat === 'number' ? lat : typeof lat === 'string' && lat.trim() !== '' ? Number(lat) : NaN;
  const lngN = typeof lng === 'number' ? lng : typeof lng === 'string' && lng.trim() !== '' ? Number(lng) : NaN;
  if (!Number.isFinite(latN) || !Number.isFinite(lngN)) return null;
  if (Math.abs(latN) > 90 || Math.abs(lngN) > 180) return null;
  return { lat: latN, lng: lngN };
}

export function isWithinRestaurantRadius(
  point: { lat: number; lng: number } | null | undefined,
  restaurant: LatLng | null | undefined,
  radiusMeters: number = BATCH_HOLD_ARRIVAL_RADIUS_METERS,
): boolean {
  if (!point || !restaurant) return false;
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return false;
  if (!Number.isFinite(restaurant.lat) || !Number.isFinite(restaurant.lng)) return false;
  return haversineMeters(point, restaurant) <= radiusMeters;
}

/**
 * Parcel readiness for a restaurant hold: ready, or preparing within the last
 * five minutes of its own estimate (deadline - 5 min through deadline). Ready
 * parcels are still subject to the existing 15-minute stale-order rule.
 */
export function isHoldParcelReadyOrPreparing(
  row: Pick<SecondOrderOrderRow, 'order_status' | 'prep_deadline'>,
  nowMs: number,
): boolean {
  if (row.order_status === 'ready') return true;
  if (row.order_status !== 'preparing') return false;
  if (!row.prep_deadline) return false;
  const deadlineMs = Date.parse(row.prep_deadline);
  if (!Number.isFinite(deadlineMs)) return false;
  const windowStartMs = deadlineMs - BATCH_HOLD_PREP_WINDOW_MINUTES * 60_000;
  return nowMs >= windowStartMs && nowMs <= deadlineMs;
}

export function isHoldParcelEligible(
  row: SecondOrderOrderRow,
  nowMs: number,
): boolean {
  if (!isHoldParcelReadyOrPreparing(row, nowMs)) return false;
  return !isOrderStale(
    { prep_deadline: row.prep_deadline ?? null, created_at: row.created_at ?? null },
    nowMs,
  );
}

export function isArrivalObservationValid(
  row: Pick<SecondOrderOrderRow, 'restaurant_arrived_at' | 'restaurant_arrival_lat' | 'restaurant_arrival_lng'>,
  restaurant: LatLng | null | undefined,
): boolean {
  if (!row.restaurant_arrived_at) return false;
  const arrivalPoint = finitePoint(row.restaurant_arrival_lat, row.restaurant_arrival_lng);
  if (!arrivalPoint) return false;
  return isWithinRestaurantRadius(arrivalPoint, restaurant);
}

export function isRiderAtRestaurantForHold(params: {
  active: SecondOrderOrderRow;
  riderLocation: RiderLocationSnapshot | null | undefined;
  restaurant: LatLng | null | undefined;
  nowMs: number;
}): boolean {
  const { active, riderLocation, restaurant, nowMs } = params;
  if (!isArrivalObservationValid(active, restaurant)) return false;
  if (active.batching_suppressed_at != null) return false;
  if (!isRiderLocationFresh(riderLocation, nowMs)) return false;
  const point = finitePoint(riderLocation?.lat, riderLocation?.lng);
  return isWithinRestaurantRadius(point, restaurant);
}

export function isLiveBatchHold(
  hold: { expires_at?: string | null; outcome?: string | null } | null | undefined,
  nowMs: number,
): boolean {
  if (!hold) return false;
  if (hold.outcome != null) return false;
  if (!hold.expires_at) return false;
  const expiresMs = Date.parse(hold.expires_at);
  return Number.isFinite(expiresMs) && nowMs < expiresMs;
}

export function remainingHoldSeconds(expiresAtIso: string | null | undefined, serverNowMs: number): number {
  if (!expiresAtIso) return 0;
  const expiresMs = Date.parse(expiresAtIso);
  if (!Number.isFinite(expiresMs)) return 0;
  return Math.max(0, Math.min(BATCH_HOLD_SECONDS, Math.ceil((expiresMs - serverNowMs) / 1000)));
}

export function formatHoldRemaining(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

import { describe, it, expect } from 'vitest';
import {
  BATCH_HOLD_ARRIVAL_RADIUS_METERS,
  BATCH_HOLD_LOCATION_MAX_AGE_MS,
  BATCH_HOLD_PREP_WINDOW_MINUTES,
  BATCH_HOLD_SECONDS,
  formatHoldRemaining,
  haversineMeters,
  holdRefusalMessage,
  isArrivalObservationValid,
  isHoldParcelEligible,
  isHoldParcelReadyOrPreparing,
  isLiveBatchHold,
  isRiderAtRestaurantForHold,
  isWithinRestaurantRadius,
  remainingHoldSeconds,
} from '@/lib/restaurantBatchHolds';
import type { SecondOrderOrderRow } from '@/lib/secondOrderOffer';

const NOW = Date.parse('2026-12-31T10:00:00.000Z');
const RESTAURANT = { lat: 12.9716, lng: 77.5946 };

function row(overrides: Partial<SecondOrderOrderRow> = {}): SecondOrderOrderRow {
  return {
    id: 'order-1',
    order_status: 'ready',
    rider_id: 'rider-1',
    restaurant_id: 'restaurant-1',
    batch_id: null,
    lat: 12.98,
    lng: 77.59,
    distance_km: 2,
    duration_seconds: 300,
    prep_deadline: new Date(NOW + 2 * 60_000).toISOString(),
    created_at: new Date(NOW - 10 * 60_000).toISOString(),
    ...overrides,
  };
}

describe('restaurant batch hold constants and pure helpers', () => {
  it('exposes the spec constants', () => {
    expect(BATCH_HOLD_SECONDS).toBe(300);
    expect(BATCH_HOLD_PREP_WINDOW_MINUTES).toBe(5);
    expect(BATCH_HOLD_ARRIVAL_RADIUS_METERS).toBe(200);
    expect(BATCH_HOLD_LOCATION_MAX_AGE_MS).toBe(60_000);
  });

  it('measures haversine distance and the 200 m radius', () => {
    expect(haversineMeters(RESTAURANT, RESTAURANT)).toBe(0);
    const about150m = { lat: RESTAURANT.lat + 0.00135, lng: RESTAURANT.lng };
    expect(isWithinRestaurantRadius(about150m, RESTAURANT)).toBe(true);
    const about250m = { lat: RESTAURANT.lat + 0.00225, lng: RESTAURANT.lng };
    expect(isWithinRestaurantRadius(about250m, RESTAURANT)).toBe(false);
    expect(isWithinRestaurantRadius(null, RESTAURANT)).toBe(false);
    expect(isWithinRestaurantRadius(RESTAURANT, null)).toBe(false);
    expect(
      isWithinRestaurantRadius({ lat: Number.NaN, lng: RESTAURANT.lng }, RESTAURANT),
    ).toBe(false);
  });

  it('accepts ready parcels and preparing parcels in the last 5 minutes of estimate', () => {
    const deadline = new Date(NOW + 3 * 60_000).toISOString();
    expect(isHoldParcelReadyOrPreparing(row({ order_status: 'ready' }), NOW)).toBe(true);
    expect(isHoldParcelReadyOrPreparing(row({ order_status: 'preparing', prep_deadline: deadline }), NOW)).toBe(true);

    const windowStart = NOW - 5 * 60_000 + 1;
    expect(
      isHoldParcelReadyOrPreparing(
        row({ order_status: 'preparing', prep_deadline: new Date(windowStart + 5 * 60_000).toISOString() }),
        windowStart,
      ),
    ).toBe(true);

    const tooEarlyDeadline = new Date(NOW + 5 * 60_000 + 1_000).toISOString();
    expect(isHoldParcelReadyOrPreparing(row({ order_status: 'preparing', prep_deadline: tooEarlyDeadline }), NOW)).toBe(false);

    const overdueDeadline = new Date(NOW - 1_000).toISOString();
    expect(isHoldParcelReadyOrPreparing(row({ order_status: 'preparing', prep_deadline: overdueDeadline }), NOW)).toBe(false);
    expect(isHoldParcelReadyOrPreparing(row({ order_status: 'preparing', prep_deadline: null }), NOW)).toBe(false);
    expect(isHoldParcelReadyOrPreparing(row({ order_status: 'confirmed', prep_deadline: deadline }), NOW)).toBe(false);
    expect(isHoldParcelReadyOrPreparing(row({ order_status: 'out_for_delivery', prep_deadline: deadline }), NOW)).toBe(false);
  });

  it('applies the stale-order rule to hold-eligible parcels', () => {
    const freshDeadline = new Date(NOW + 60_000).toISOString();
    expect(
      isHoldParcelEligible(row({ order_status: 'ready', prep_deadline: freshDeadline }), NOW),
    ).toBe(true);

    const staleCreated = new Date(NOW - 50 * 60_000).toISOString();
    expect(
      isHoldParcelEligible(
        row({ order_status: 'ready', prep_deadline: null, created_at: staleCreated }),
        NOW,
      ),
    ).toBe(false);

    const staleDeadline = new Date(NOW - 16 * 60_000).toISOString();
    expect(
      isHoldParcelEligible(row({ order_status: 'ready', prep_deadline: staleDeadline }), NOW),
    ).toBe(false);
  });

  it('validates the stored arrival observation against restaurant coordinates', () => {
    const near = { lat: RESTAURANT.lat + 0.001, lng: RESTAURANT.lng };
    const far = { lat: RESTAURANT.lat + 0.01, lng: RESTAURANT.lng };
    expect(
      isArrivalObservationValid(
        {
          restaurant_arrived_at: new Date(NOW - 1000).toISOString(),
          restaurant_arrival_lat: near.lat,
          restaurant_arrival_lng: near.lng,
        },
        RESTAURANT,
      ),
    ).toBe(true);
    expect(
      isArrivalObservationValid(
        {
          restaurant_arrived_at: new Date(NOW - 1000).toISOString(),
          restaurant_arrival_lat: far.lat,
          restaurant_arrival_lng: far.lng,
        },
        RESTAURANT,
      ),
    ).toBe(false);
    expect(
      isArrivalObservationValid(
        {
          restaurant_arrived_at: null,
          restaurant_arrival_lat: near.lat,
          restaurant_arrival_lng: near.lng,
        },
        RESTAURANT,
      ),
    ).toBe(false);
  });

  it('requires arrival, unsuppressed trip, fresh location and radius for hold mode', () => {
    const near = { lat: RESTAURANT.lat + 0.001, lng: RESTAURANT.lng };
    const active = row({
      restaurant_arrived_at: new Date(NOW - 60_000).toISOString(),
      restaurant_arrival_lat: near.lat,
      restaurant_arrival_lng: near.lng,
    });
    const freshLocation = {
      lat: near.lat,
      lng: near.lng,
      updatedAt: new Date(NOW - 5_000).toISOString(),
    };
    expect(
      isRiderAtRestaurantForHold({
        active,
        riderLocation: freshLocation,
        restaurant: RESTAURANT,
        nowMs: NOW,
      }),
    ).toBe(true);

    expect(
      isRiderAtRestaurantForHold({
        active,
        riderLocation: { ...freshLocation, updatedAt: new Date(NOW - 60_001).toISOString() },
        restaurant: RESTAURANT,
        nowMs: NOW,
      }),
    ).toBe(false);
    expect(
      isRiderAtRestaurantForHold({
        active: { ...active, batching_suppressed_at: new Date(NOW - 1000).toISOString() },
        riderLocation: freshLocation,
        restaurant: RESTAURANT,
        nowMs: NOW,
      }),
    ).toBe(false);
    expect(
      isRiderAtRestaurantForHold({
        active,
        riderLocation: { ...freshLocation, lat: RESTAURANT.lat + 0.02 },
        restaurant: RESTAURANT,
        nowMs: NOW,
      }),
    ).toBe(false);
    expect(
      isRiderAtRestaurantForHold({
        active: { ...active, restaurant_arrived_at: null },
        riderLocation: freshLocation,
        restaurant: RESTAURANT,
        nowMs: NOW,
      }),
    ).toBe(false);
  });

  it('computes live holds, remaining seconds and display formatting', () => {
    const expires = new Date(NOW + 125_000).toISOString();
    expect(isLiveBatchHold({ expires_at: expires, outcome: null }, NOW)).toBe(true);
    expect(isLiveBatchHold({ expires_at: expires, outcome: 'succeeded' }, NOW)).toBe(false);
    expect(isLiveBatchHold({ expires_at: new Date(NOW).toISOString(), outcome: null }, NOW)).toBe(false);
    expect(isLiveBatchHold({ expires_at: expires }, NOW)).toBe(true);
    expect(isLiveBatchHold(null, NOW)).toBe(false);

    expect(remainingHoldSeconds(expires, NOW)).toBe(125);
    expect(remainingHoldSeconds(expires, NOW + 125_000)).toBe(0);
    expect(remainingHoldSeconds(new Date(NOW + 400_000).toISOString(), NOW)).toBe(300);
    expect(remainingHoldSeconds('not-a-date', NOW)).toBe(0);
    expect(formatHoldRemaining(125)).toBe('2:05');
    expect(formatHoldRemaining(0)).toBe('0:00');
    expect(formatHoldRemaining(300)).toBe('5:00');
  });

  it('maps hold refusal reasons to rider-facing messages', () => {
    expect(holdRefusalMessage('hold_active')).toContain('restaurant hold');
    expect(holdRefusalMessage('not_at_restaurant')).toContain('arrived');
    expect(holdRefusalMessage('too_far')).toContain('200 m');
    expect(holdRefusalMessage('stale_location')).toBeTruthy();
    expect(holdRefusalMessage('batching_disabled')).toBeTruthy();
    expect(holdRefusalMessage('unknown_reason')).toBeNull();
    expect(holdRefusalMessage(null)).toBeNull();
  });
});

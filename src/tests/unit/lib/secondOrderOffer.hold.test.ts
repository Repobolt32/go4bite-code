import { describe, it, expect } from 'vitest';
import {
  isActiveOrderEligibleForSecondOrder,
  isCandidateOrderEligibleForSecondOrder,
  type SecondOrderOrderRow,
} from '@/lib/secondOrderOffer';

const NOW = Date.parse('2026-12-31T10:00:00.000Z');
const NOW_ISO = new Date(NOW).toISOString();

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
    restaurant_arrived_at: new Date(NOW - 60_000).toISOString(),
    restaurant_arrival_lat: 12.9717,
    restaurant_arrival_lng: 77.5947,
    batching_suppressed_at: null,
    ...overrides,
  };
}

const holdOpts = { holdMode: true, nowMs: NOW, allowBatched: true };

describe('second-order hold-mode eligibility', () => {
  it('accepts an arrived, unsuppressed ready active order', () => {
    expect(isActiveOrderEligibleForSecondOrder(row(), new Set(), holdOpts)).toBe(true);
  });

  it('accepts an arrived active order preparing within the last 5 minutes', () => {
    const within = row({
      order_status: 'preparing',
      prep_deadline: new Date(NOW + 4 * 60_000).toISOString(),
    });
    expect(isActiveOrderEligibleForSecondOrder(within, new Set(), holdOpts)).toBe(true);

    const tooEarly = row({
      order_status: 'preparing',
      prep_deadline: new Date(NOW + 6 * 60_000).toISOString(),
    });
    expect(isActiveOrderEligibleForSecondOrder(tooEarly, new Set(), holdOpts)).toBe(false);

    const overdue = row({
      order_status: 'preparing',
      prep_deadline: new Date(NOW - 1_000).toISOString(),
    });
    expect(isActiveOrderEligibleForSecondOrder(overdue, new Set(), holdOpts)).toBe(false);
  });

  it('requires stored arrival details and absence of batching suppression', () => {
    expect(
      isActiveOrderEligibleForSecondOrder(row({ restaurant_arrived_at: null }), new Set(), holdOpts),
    ).toBe(false);
    expect(
      isActiveOrderEligibleForSecondOrder(row({ restaurant_arrival_lat: null }), new Set(), holdOpts),
    ).toBe(false);
    expect(
      isActiveOrderEligibleForSecondOrder(
        row({ restaurant_arrival_lng: null }),
        new Set(),
        holdOpts,
      ),
    ).toBe(false);
    expect(
      isActiveOrderEligibleForSecondOrder(
        row({ batching_suppressed_at: NOW_ISO }),
        new Set(),
        holdOpts,
      ),
    ).toBe(false);
  });

  it('rejects stale active orders in hold mode', () => {
    const stale = row({
      order_status: 'ready',
      prep_deadline: new Date(NOW - 16 * 60_000).toISOString(),
    });
    expect(isActiveOrderEligibleForSecondOrder(stale, new Set(), holdOpts)).toBe(false);
  });

  it('accepts unassigned ready or last-5-minute preparing candidates', () => {
    const candidate = row({
      rider_id: null,
      restaurant_arrived_at: null,
      restaurant_arrival_lat: null,
      restaurant_arrival_lng: null,
    });
    expect(isCandidateOrderEligibleForSecondOrder(candidate, 'restaurant-1', new Set(), holdOpts)).toBe(true);

    const preparing = {
      ...candidate,
      order_status: 'preparing',
      prep_deadline: new Date(NOW + 2 * 60_000).toISOString(),
    };
    expect(isCandidateOrderEligibleForSecondOrder(preparing, 'restaurant-1', new Set(), holdOpts)).toBe(true);

    const tooEarly = {
      ...candidate,
      order_status: 'preparing',
      prep_deadline: new Date(NOW + 20 * 60_000).toISOString(),
    };
    expect(isCandidateOrderEligibleForSecondOrder(tooEarly, 'restaurant-1', new Set(), holdOpts)).toBe(false);

    expect(isCandidateOrderEligibleForSecondOrder({ ...candidate, rider_id: 'other' }, 'restaurant-1', new Set(), holdOpts)).toBe(false);
    expect(isCandidateOrderEligibleForSecondOrder(candidate, 'restaurant-2', new Set(), holdOpts)).toBe(false);
    expect(
      isCandidateOrderEligibleForSecondOrder(
        { ...candidate, batch_id: 'batch-1' },
        'restaurant-1',
        new Set(),
        { holdMode: true, nowMs: NOW },
      ),
    ).toBe(false);
    expect(isCandidateOrderEligibleForSecondOrder(candidate, 'restaurant-1', new Set(['order-1']), holdOpts)).toBe(false);
    expect(isCandidateOrderEligibleForSecondOrder({ ...candidate, pickup_issue_at: NOW_ISO }, 'restaurant-1', new Set(), holdOpts)).toBe(false);
  });

  it('keeps the non-hold ready-only behavior unchanged', () => {
    const preparing = row({ order_status: 'preparing' });
    expect(
      isActiveOrderEligibleForSecondOrder(preparing, new Set(), { allowBatched: true }),
    ).toBe(false);
    const readyNoArrival = row({ restaurant_arrived_at: null });
    expect(
      isActiveOrderEligibleForSecondOrder(readyNoArrival, new Set(), { allowBatched: true }),
    ).toBe(true);
  });
});

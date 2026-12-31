import { describe, it, expect } from 'vitest';
import {
  AUTOMATIC_BATCH_KITCHEN_WAIT_MINUTES,
  evaluateAutomaticBatch,
  selectBestSecondOrderOffer,
  type AutomaticBatchLegResolver,
  type AutomaticBatchOrderSnapshot,
  type LatLng,
  type RiderLocationSnapshot,
} from '@/lib/automaticBatch';
import type { RiderPayoutConfig } from '@/lib/riderPayout';

const NOW = Date.parse('2026-12-31T10:00:00.000Z');
const RESTAURANT: LatLng = { lat: 10, lng: 20 };
const RIDER_LOCATION: RiderLocationSnapshot = {
  lat: 10.0002,
  lng: 20.0002,
  updatedAt: new Date(NOW - 10_000).toISOString(),
};
const PAYOUT_CONFIG: RiderPayoutConfig = {
  flatUpTo2Km: 20,
  perKmAbove2: 12,
  returnPayEnabled: false,
  returnPayPerKm: 3,
  peakPayEnabled: false,
  peakPayStart: null,
  peakPayEnd: null,
  peakPayAmount: 0,
};
const ACTIVE_COORDS: LatLng = { lat: 10.02, lng: 20 };
const CANDIDATE_COORDS: LatLng = { lat: 10.03, lng: 20 };

function keyOf(from: LatLng, to: LatLng): string {
  return `${from.lat},${from.lng}->${to.lat},${to.lng}`;
}

function resolver(
  legs: Record<string, { distanceKm: number; durationSeconds: number } | null>,
): AutomaticBatchLegResolver {
  return (from, to) => legs[keyOf(from, to)] ?? null;
}

function legsFixture(crossSeconds = 60) {
  return {
    [keyOf({ lat: RIDER_LOCATION.lat, lng: RIDER_LOCATION.lng }, RESTAURANT)]: {
      distanceKm: 0.4,
      durationSeconds: 240,
    },
    [keyOf(RESTAURANT, ACTIVE_COORDS)]: { distanceKm: 3, durationSeconds: 600 },
    [keyOf(RESTAURANT, CANDIDATE_COORDS)]: { distanceKm: 1.5, durationSeconds: 480 },
    [keyOf(ACTIVE_COORDS, CANDIDATE_COORDS)]: { distanceKm: 1.2, durationSeconds: crossSeconds },
    [keyOf(CANDIDATE_COORDS, ACTIVE_COORDS)]: { distanceKm: 1.2, durationSeconds: crossSeconds },
  };
}

function order(
  id: string,
  coords: LatLng,
  prepDeadlineIso: string,
  overrides: Partial<AutomaticBatchOrderSnapshot> = {},
): AutomaticBatchOrderSnapshot {
  return {
    id,
    restaurantId: 'restaurant-1',
    orderStatus: 'preparing',
    lat: coords.lat,
    lng: coords.lng,
    distanceKm: 1,
    durationSeconds: 300,
    prepDeadline: prepDeadlineIso,
    acceptedAt: new Date(NOW - 30 * 60_000).toISOString(),
    riderAcceptedAt: new Date(NOW - 20 * 60_000).toISOString(),
    createdAt: new Date(NOW - 20 * 60_000).toISOString(),
    etaMinutes: 30,
    riderEarning: 40,
    riderPeakPay: null,
    ...overrides,
  };
}

function evaluateHold(
  opts: {
    activeStatus?: string;
    candidateStatus?: string;
    crossSeconds?: number;
    prepDeadlineOffsetMs?: number;
    deadlineOffsetMs?: number;
  } = {},
) {
  const prepDeadline = new Date(NOW + (opts.prepDeadlineOffsetMs ?? 3 * 60_000)).toISOString();
  return evaluateAutomaticBatch({
    activeOrder: order(
      'aaaaaaaa-0000-4000-8000-000000000001',
      ACTIVE_COORDS,
      prepDeadline,
      { orderStatus: opts.activeStatus ?? 'preparing' },
    ),
    candidateOrder: order(
      'bbbbbbbb-0000-4000-8000-000000000002',
      CANDIDATE_COORDS,
      new Date(NOW + (opts.deadlineOffsetMs ?? 12 * 60_000)).toISOString(),
      { orderStatus: opts.candidateStatus ?? 'preparing' },
    ),
    riderLocation: RIDER_LOCATION,
    restaurant: RESTAURANT,
    nowMs: NOW,
    payoutConfig: PAYOUT_CONFIG,
    resolveLeg: resolver(legsFixture(opts.crossSeconds ?? 60)),
    holdMode: true,
  });
}

describe('automatic batch evaluation in restaurant hold mode', () => {
  it('zeroes the rider-to-restaurant leg in both predictions and the offer route', () => {
    const result = evaluateHold();
    expect(result.compatible).toBe(true);
    if (!result.compatible) return;
    expect(result.offer.holdMode).toBe(true);
    expect(result.offer.route.legs.riderToRestaurant).toEqual({ distanceKm: 0, durationSeconds: 0 });
    expect(result.offer.route.legs.firstStopToSecondStop.durationSeconds).toBe(60);
  });

  it('adds 5 minutes kitchen wait when a parcel is still preparing and excludes it from route delay', () => {
    const result = evaluateHold({ activeStatus: 'preparing', candidateStatus: 'ready' });
    expect(result.compatible).toBe(true);
    if (!result.compatible) return;
    expect(result.offer.kitchenWaitMinutes).toBe(AUTOMATIC_BATCH_KITCHEN_WAIT_MINUTES);
    for (const evaluation of result.evaluations) {
      expect(evaluation.compatible).toBe(true);
      // The 5 min kitchen wait is excluded from added route delay, so the
      // first delivery never carries added delay.
      expect(evaluation.addedDelayFirstMs).toBe(0);
      expect(evaluation.maxAddedDelayMs).toBeLessThanOrEqual(5 * 60_000);
    }
  });

  it('charges no kitchen wait when both parcels are already ready', () => {
    const result = evaluateHold({ activeStatus: 'ready', candidateStatus: 'ready' });
    expect(result.compatible).toBe(true);
    if (!result.compatible) return;
    expect(result.offer.kitchenWaitMinutes).toBe(0);
  });

  it('still enforces the 5-minute inter-customer travel limit', () => {
    const result = evaluateHold({ crossSeconds: 301 });
    expect(result.compatible).toBe(false);
    if (result.compatible) return;
    expect(result.reason).toBe('no_compatible_sequence');
    expect(result.evaluations.every((e) => e.reasons.includes('inter_customer_travel'))).toBe(true);
  });

  it('still enforces the 5-minute route delay limit excluding kitchen wait', () => {
    // Cross leg 300s + handover 120s makes the second customer ~420s later than
    // solo unless the cross leg is short. Use asymmetric legs to exceed 5 min
    // for one sequence.
    const legs = legsFixture(60);
    legs[keyOf(ACTIVE_COORDS, CANDIDATE_COORDS)] = { distanceKm: 1.2, durationSeconds: 900 };
    const prepDeadline = new Date(NOW + 3 * 60_000).toISOString();
    const result = evaluateAutomaticBatch({
      activeOrder: order('aaaaaaaa-0000-4000-8000-000000000001', ACTIVE_COORDS, prepDeadline, {
        orderStatus: 'ready',
      }),
      candidateOrder: order(
        'bbbbbbbb-0000-4000-8000-000000000002',
        CANDIDATE_COORDS,
        new Date(NOW + 30 * 60_000).toISOString(),
      ),
      riderLocation: RIDER_LOCATION,
      restaurant: RESTAURANT,
      nowMs: NOW,
      payoutConfig: PAYOUT_CONFIG,
      resolveLeg: resolver(legs),
      holdMode: true,
    });
    expect(result.compatible).toBe(true);
    if (!result.compatible) return;
    // Candidate-first keeps the candidate's first leg short and avoids the
    // 15-minute cross leg to the candidate.
    expect(result.offer.stopOrder[0]).toBe('bbbbbbbb-0000-4000-8000-000000000002');

    legs[keyOf(ACTIVE_COORDS, CANDIDATE_COORDS)] = { distanceKm: 1.2, durationSeconds: 1200 };
    legs[keyOf(CANDIDATE_COORDS, ACTIVE_COORDS)] = { distanceKm: 1.2, durationSeconds: 1200 };
    const overLimit = evaluateAutomaticBatch({
      activeOrder: order('aaaaaaaa-0000-4000-8000-000000000001', ACTIVE_COORDS, prepDeadline, {
        orderStatus: 'ready',
      }),
      candidateOrder: order(
        'bbbbbbbb-0000-4000-8000-000000000002',
        CANDIDATE_COORDS,
        new Date(NOW + 30 * 60_000).toISOString(),
      ),
      riderLocation: RIDER_LOCATION,
      restaurant: RESTAURANT,
      nowMs: NOW,
      payoutConfig: PAYOUT_CONFIG,
      resolveLeg: resolver(legs),
      holdMode: true,
    });
    expect(overLimit.compatible).toBe(false);
    if (!overLimit.compatible) {
      expect(overLimit.evaluations.every((e) => e.reasons.includes('added_delay'))).toBe(true);
    }
  });

  it('charges the 5-minute kitchen wait against deadline slack while keeping route delay unchanged', () => {
    const prepDeadline = new Date(NOW + 10 * 60_000).toISOString();
    const base = {
      activeOrder: order('aaaaaaaa-0000-4000-8000-000000000001', ACTIVE_COORDS, prepDeadline),
      candidateOrder: order('bbbbbbbb-0000-4000-8000-000000000002', CANDIDATE_COORDS, prepDeadline),
      riderLocation: RIDER_LOCATION,
      restaurant: RESTAURANT,
      nowMs: NOW,
      payoutConfig: PAYOUT_CONFIG,
      resolveLeg: resolver(legsFixture(60)),
      holdMode: true,
    };
    const preparing = evaluateAutomaticBatch(base);
    const ready = evaluateAutomaticBatch({
      ...base,
      activeOrder: { ...base.activeOrder, orderStatus: 'ready' },
      candidateOrder: { ...base.candidateOrder, orderStatus: 'ready' },
    });
    expect(preparing.compatible && ready.compatible).toBe(true);
    if (!preparing.compatible || !ready.compatible) return;
    expect(preparing.offer.stopOrder).toEqual(ready.offer.stopOrder);
    const preparingSlack = preparing.offer.deadlines.secondOrder.deadlineAtMs; // sanity: deadlines independent of kitchen wait
    expect(preparingSlack).toBe(ready.offer.deadlines.secondOrder.deadlineAtMs);
    const preparingEval = preparing.evaluations.find(
      (e) => e.firstOrderId === preparing.offer.firstOrderId,
    );
    const readyEval = ready.evaluations.find((e) => e.firstOrderId === ready.offer.firstOrderId);
    expect(preparingEval && readyEval).toBeTruthy();
    if (!preparingEval || !readyEval) return;
    expect((preparingEval.minDeadlineSlackMs ?? 0) - (readyEval.minDeadlineSlackMs ?? 0)).toBe(
      -AUTOMATIC_BATCH_KITCHEN_WAIT_MINUTES * 60_000,
    );
    expect(preparingEval.addedDelayFirstMs).toBe(readyEval.addedDelayFirstMs);
    expect(preparingEval.addedDelaySecondMs).toBe(readyEval.addedDelaySecondMs);
  });

  it('changes the offer version when toggling hold mode', () => {
    const base = {
      activeOrder: order('aaaaaaaa-0000-4000-8000-000000000001', ACTIVE_COORDS, new Date(NOW + 10 * 60_000).toISOString(), { orderStatus: 'ready' }),
      candidateOrder: order('bbbbbbbb-0000-4000-8000-000000000002', CANDIDATE_COORDS, new Date(NOW + 12 * 60_000).toISOString(), { orderStatus: 'ready' }),
      riderLocation: RIDER_LOCATION,
      restaurant: RESTAURANT,
      nowMs: NOW,
      payoutConfig: PAYOUT_CONFIG,
      resolveLeg: resolver(legsFixture(60)),
    };
    const normal = evaluateAutomaticBatch(base);
    const hold = evaluateAutomaticBatch({ ...base, holdMode: true });
    expect(normal.compatible && hold.compatible).toBe(true);
    if (!normal.compatible || !hold.compatible) return;
    expect(normal.offer.holdMode).toBeUndefined();
    expect(hold.offer.holdMode).toBe(true);
    expect(normal.offer.version).not.toBe(hold.offer.version);
  });

  it('selectBestSecondOrderOffer propagates hold mode to returned offers', () => {
    const offer = selectBestSecondOrderOffer({
      activeOrder: order('aaaaaaaa-0000-4000-8000-000000000001', ACTIVE_COORDS, new Date(NOW + 10 * 60_000).toISOString()),
      candidateOrders: [
        order('bbbbbbbb-0000-4000-8000-000000000002', CANDIDATE_COORDS, new Date(NOW + 12 * 60_000).toISOString()),
      ],
      riderLocation: RIDER_LOCATION,
      restaurant: RESTAURANT,
      nowMs: NOW,
      payoutConfig: PAYOUT_CONFIG,
      resolveLeg: resolver(legsFixture(60)),
      holdMode: true,
    });
    expect(offer).not.toBeNull();
    expect(offer?.holdMode).toBe(true);
    expect(offer?.kitchenWaitMinutes).toBe(5);
  });
});

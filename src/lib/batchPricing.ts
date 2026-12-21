import {
  DEFAULT_RIDER_PAYOUT,
  calculateRiderPayout,
  calculateTripPayout,
  type RiderPayoutConfig,
} from '@/lib/riderPayout';

export interface TripPrice {
  feeA: number;
  feeB: number;
  basePayA: number;
  returnPayA: number;
  basePayB: number;
  returnPayB: number;
  tripDeadMiles: 0;
  tripEarning: number;
}

/**
 * Shared trip pricing for both combine paths (combineAndDispatch + combineHeldPair)
 * and lost-batch advisories. Stop 1 earns base pay only (no return pay); stop 2
 * earns base pay plus return pay for the symmetric return trip back to the restaurant.
 * Live in a non-'use server' module so the sync export is legal.
 */
export function priceTrip(
  distA: number,
  distB: number,
  config: RiderPayoutConfig = DEFAULT_RIDER_PAYOUT,
): TripPrice {
  const basePayA = calculateRiderPayout(distA, config);
  const returnPayA = 0;
  const feeA = basePayA;

  const stopB = calculateTripPayout(distB, config);
  const basePayB = stopB.basePay;
  const returnPayB = stopB.returnPay;
  const feeB = basePayB + returnPayB;

  const tripEarning = feeA + feeB;
  return {
    feeA,
    feeB,
    basePayA,
    returnPayA,
    basePayB,
    returnPayB,
    tripDeadMiles: 0,
    tripEarning,
  };
}

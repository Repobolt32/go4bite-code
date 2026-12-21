import {
  DEFAULT_RIDER_PAYOUT,
  calculateTripPayout,
  type RiderPayoutConfig,
} from '@/lib/riderPayout';

export interface TripPrice {
  feeA: number;
  feeB: number;
  basePayA: number;
  returnPayA: number;
  peakPayA: number;
  basePayB: number;
  returnPayB: number;
  peakPayB: number;
  tripDeadMiles: 0;
  tripEarning: number;
}

export interface PriceTripOptions {
  peakPayA?: number | null;
  peakPayB?: number | null;
}

/**
 * Shared trip pricing for both combine paths (combineAndDispatch + combineHeldPair)
 * and lost-batch advisories. Stop 1 earns base pay + its frozen peak pay (no return pay);
 * stop 2 earns base pay + return pay + its frozen peak pay.
 * Live in a non-'use server' module so the sync export is legal.
 */
export function priceTrip(
  distA: number,
  distB: number,
  config: RiderPayoutConfig = DEFAULT_RIDER_PAYOUT,
  options?: PriceTripOptions,
): TripPrice {
  const stopA = calculateTripPayout(distA, config, {
    includeReturnPay: false,
    frozenPeakPay: options?.peakPayA ?? 0,
  });
  const stopB = calculateTripPayout(distB, config, {
    includeReturnPay: true,
    frozenPeakPay: options?.peakPayB ?? 0,
  });

  const tripEarning = stopA.total + stopB.total;
  return {
    feeA: stopA.total,
    feeB: stopB.total,
    basePayA: stopA.basePay,
    returnPayA: stopA.returnPay,
    peakPayA: stopA.peakPay,
    basePayB: stopB.basePay,
    returnPayB: stopB.returnPay,
    peakPayB: stopB.peakPay,
    tripDeadMiles: 0,
    tripEarning,
  };
}

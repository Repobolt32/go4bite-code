import { describe, it, expect } from 'vitest';
import { priceTrip } from '@/lib/batchPricing';
import { DEFAULT_RIDER_PAYOUT, type RiderPayoutConfig } from '@/lib/riderPayout';

describe('priceTrip', () => {
  it('pays base pay only with zero return pay when return pay is disabled', () => {
    const res = priceTrip(1.5, 3.3, {
      ...DEFAULT_RIDER_PAYOUT,
      returnPayEnabled: false,
      returnPayPerKm: 3,
    });

    expect(res).toEqual({
      feeA: 20,
      feeB: 40,
      basePayA: 20,
      returnPayA: 0,
      basePayB: 40,
      returnPayB: 0,
      tripDeadMiles: 0,
      tripEarning: 60,
    });
  });

  it('pays return pay only on the last stop (stop B) when return pay is enabled', () => {
    const cfg: RiderPayoutConfig = {
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: true,
      returnPayPerKm: 3,
    };

    // Stop 1: 3.3 km -> base 40, return 0; Stop 2: 2.2 km -> base 26, return round(2.2 * 3) = 7
    expect(priceTrip(3.3, 2.2, cfg)).toEqual({
      feeA: 40,
      feeB: 33,
      basePayA: 40,
      returnPayA: 0,
      basePayB: 26,
      returnPayB: 7,
      tripDeadMiles: 0,
      tripEarning: 73,
    });
  });

  it('applies return pay on a short (<= 2 km) final stop without flat-slab clamping', () => {
    const cfg: RiderPayoutConfig = {
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: true,
      returnPayPerKm: 3,
    };

    // Stop 1: 3.3 km -> base 40, return 0; Stop 2: 1.5 km -> base 20, return round(1.5 * 3) = 5
    expect(priceTrip(3.3, 1.5, cfg)).toEqual({
      feeA: 40,
      feeB: 25,
      basePayA: 40,
      returnPayA: 0,
      basePayB: 20,
      returnPayB: 5,
      tripDeadMiles: 0,
      tripEarning: 65,
    });
  });
});

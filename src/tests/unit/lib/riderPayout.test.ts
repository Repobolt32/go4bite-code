import { describe, it, expect } from 'vitest';
import {
  DEFAULT_RIDER_PAYOUT,
  calculateReturnPay,
  calculateRiderPayout,
  calculateTripPayout,
  hasSettlementActivity,
  payoutConfigFromRow,
  stripReturnPayOnCancel,
  validateRiderPayoutConfig,
  type RiderPayoutConfig,
} from '@/lib/riderPayout';
import { calculateDeliveryFee } from '@/lib/deliveryFee';

describe('calculateRiderPayout', () => {
  it('matches calculateDeliveryFee identically across distances and custom configs', () => {
    const distances = [0, 1.5, 2.0, 2.01, 2.1, 3.3, 5.01, 7.2, 210];
    for (const d of distances) {
      expect(calculateRiderPayout(d)).toBe(calculateDeliveryFee(d));
    }

    const config: RiderPayoutConfig = {
      flatUpTo2Km: 30,
      perKmAbove2: 20,
      returnPayEnabled: true,
      returnPayPerKm: 5,
    };
    expect(calculateRiderPayout(1, config)).toBe(30);
    expect(calculateRiderPayout(3.3, config)).toBe(66);
    expect(calculateRiderPayout(3.3, config)).toBe(calculateDeliveryFee(3.3, config));
  });

  it('matches the #68 worked verification table', () => {
    expect(calculateRiderPayout(2.0)).toBe(20);
    expect(calculateRiderPayout(2.01)).toBe(24);
    expect(calculateRiderPayout(2.1)).toBe(25);
    expect(calculateRiderPayout(3.3)).toBe(40);
    expect(calculateRiderPayout(5.01)).toBe(60);
  });

  it('rejects invalid distances', () => {
    expect(() => calculateRiderPayout(-0.01)).toThrow(RangeError);
    expect(() => calculateRiderPayout(Number.NaN)).toThrow(RangeError);
    expect(() => calculateRiderPayout(Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });
});

describe('calculateReturnPay & calculateTripPayout', () => {
  it('returns 0 return pay when disabled and defaults to off at ₹3/km', () => {
    expect(DEFAULT_RIDER_PAYOUT).toMatchObject({
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: false,
      returnPayPerKm: 3,
    });
    expect(calculateReturnPay(3.3, DEFAULT_RIDER_PAYOUT)).toBe(0);
    expect(calculateTripPayout(3.3, DEFAULT_RIDER_PAYOUT)).toEqual({
      basePay: 40,
      returnPay: 0,
      peakPay: 0,
      total: 40,
    });
  });

  it('computes round(distance * rate) at every distance (no flat slab) when enabled', () => {
    const cfg: RiderPayoutConfig = {
      flatUpTo2Km: 20,
      perKmAbove2: 12,
      returnPayEnabled: true,
      returnPayPerKm: 3,
    };
    expect(calculateReturnPay(0, cfg)).toBe(0);
    expect(calculateReturnPay(1.5, cfg)).toBe(5); // round(4.5) = 5
    expect(calculateReturnPay(2.0, cfg)).toBe(6); // 2 * 3 = 6 (no flat slab)
    expect(calculateReturnPay(3.3, cfg)).toBe(10); // round(9.9) = 10
    expect(calculateReturnPay(3.1, cfg)).toBe(9); // round(9.3) = 9

    expect(calculateTripPayout(1.5, cfg)).toEqual({
      basePay: 20,
      returnPay: 5,
      peakPay: 0,
      total: 25,
    });
    expect(calculateTripPayout(3.3, cfg)).toEqual({
      basePay: 40,
      returnPay: 10,
      peakPay: 0,
      total: 50,
    });
  });

  it('rejects invalid distances on calculateReturnPay', () => {
    const cfg: RiderPayoutConfig = { ...DEFAULT_RIDER_PAYOUT, returnPayEnabled: true };
    expect(() => calculateReturnPay(-1, cfg)).toThrow(RangeError);
    expect(() => calculateReturnPay(Number.NaN, cfg)).toThrow(RangeError);
    expect(() => calculateReturnPay(Number.POSITIVE_INFINITY, cfg)).toThrow(RangeError);
  });
});

describe('validateRiderPayoutConfig', () => {
  it('accepts the defaults and rejects boundary drops (2 * rate < flat)', () => {
    expect(validateRiderPayoutConfig(DEFAULT_RIDER_PAYOUT)).toBeNull();
    expect(
      validateRiderPayoutConfig({ ...DEFAULT_RIDER_PAYOUT, flatUpTo2Km: 20, perKmAbove2: 9 }),
    ).toMatch(/at least ₹10\/km/i);
    expect(
      validateRiderPayoutConfig({ ...DEFAULT_RIDER_PAYOUT, flatUpTo2Km: 20, perKmAbove2: 10 }),
    ).toBeNull();
  });

  it('validates returnPayPerKm as a whole rupee between 1 and 1000', () => {
    expect(
      validateRiderPayoutConfig({ ...DEFAULT_RIDER_PAYOUT, returnPayEnabled: true, returnPayPerKm: 1 }),
    ).toBeNull();
    expect(
      validateRiderPayoutConfig({ ...DEFAULT_RIDER_PAYOUT, returnPayEnabled: true, returnPayPerKm: 1000 }),
    ).toBeNull();

    for (const badRate of [0, -2, 2.5, 1001, Number.NaN]) {
      expect(
        validateRiderPayoutConfig({
          ...DEFAULT_RIDER_PAYOUT,
          returnPayEnabled: true,
          returnPayPerKm: badRate,
        }),
      ).toMatch(/whole number between ₹1 and ₹1,000/i);
    }
  });
});

describe('payoutConfigFromRow', () => {
  it('maps unified DB column names and return pay settings, falling back on invalid rows', () => {
    expect(
      payoutConfigFromRow({
        delivery_flat_upto_2_km: 25,
        delivery_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 5,
      }),
    ).toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: true,
      returnPayPerKm: 5,
    });

    // Legacy row without return pay columns uses safe defaults (return pay off, ₹3/km)
    expect(
      payoutConfigFromRow({
        delivery_flat_upto_2_km: 25,
        delivery_per_km_above_2: 15,
      }),
    ).toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: false,
      returnPayPerKm: 3,
    });

    // Invalid return pay rate falls back safely to return pay off + ₹3/km
    expect(
      payoutConfigFromRow({
        delivery_flat_upto_2_km: 25,
        delivery_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 0,
      }),
    ).toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: false,
      returnPayPerKm: 3,
    });

    expect(
      payoutConfigFromRow({
        delivery_flat_upto_2_km: 25,
        delivery_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 3.5,
      }),
    ).toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: false,
      returnPayPerKm: 3,
    });

    expect(payoutConfigFromRow(null)).toEqual(DEFAULT_RIDER_PAYOUT);
    expect(payoutConfigFromRow({})).toEqual(DEFAULT_RIDER_PAYOUT);
    expect(
      payoutConfigFromRow({
        delivery_flat_upto_2_km: 30,
        delivery_per_km_above_2: 10,
      }),
    ).toEqual(DEFAULT_RIDER_PAYOUT);
  });
});

describe('stripReturnPayOnCancel', () => {
  it('drops return pay and restores base pay when breakdown is present', () => {
    expect(stripReturnPayOnCancel({ rider_base_pay: 40, rider_earning: 50 })).toEqual({
      rider_return_pay: 0,
      rider_earning: 40,
    });
  });

  it('treats stored payout as base pay on legacy orders without breakdown', () => {
    expect(stripReturnPayOnCancel({ rider_base_pay: null, rider_earning: 40 })).toEqual({
      rider_return_pay: 0,
      rider_earning: 40,
    });
    expect(stripReturnPayOnCancel({ rider_base_pay: null, rider_earning: null })).toEqual({
      rider_return_pay: 0,
    });
  });
});

describe('hasSettlementActivity', () => {
  it('is true whenever at least one delivered row exists', () => {
    expect(hasSettlementActivity([{ rider_earning: 0 }], [], [])).toBe(true);
  });

  it('is true for a non-zero cancelled-after-pickup earning', () => {
    expect(hasSettlementActivity([], [{ rider_earning: 49 }], [])).toBe(true);
    expect(hasSettlementActivity([], [{ rider_earning: 0 }], [])).toBe(false);
  });

  it('is true only for returned rows carrying a non-zero return leg', () => {
    expect(hasSettlementActivity([], [], [
      { status: 'returned', return_leg_earning: 49, penalty_amount: 0 },
    ])).toBe(true);
    expect(hasSettlementActivity([], [], [
      { status: 'returned', return_leg_earning: 0, penalty_amount: 0 },
    ])).toBe(false);
    expect(hasSettlementActivity([], [], [
      { status: 'force_closed', return_leg_earning: 49, penalty_amount: 100 },
    ])).toBe(false);
  });

  it('is false when there are no rows at all', () => {
    expect(hasSettlementActivity([], [], [])).toBe(false);
  });

  it('is true for an unapplied penalty even with zero deliveries and zero legs', () => {
    expect(hasSettlementActivity([], [], [], [{ penalty_amount: 100 }])).toBe(true);
    expect(
      hasSettlementActivity(
        [],
        [],
        [{ status: 'force_closed', return_leg_earning: 0, penalty_amount: 100 }],
        [{ penalty_amount: 100 }],
      ),
    ).toBe(true);
  });

  it('ignores zero or missing unapplied penalty amounts', () => {
    expect(hasSettlementActivity([], [], [], [{ penalty_amount: 0 }])).toBe(false);
    expect(hasSettlementActivity([], [], [], [{ penalty_amount: null }])).toBe(false);
    expect(hasSettlementActivity([], [], [], [])).toBe(false);
  });
});

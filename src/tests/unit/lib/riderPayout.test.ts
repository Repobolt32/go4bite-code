import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  DEFAULT_RIDER_BASE_CONFIG,
  DEFAULT_RIDER_PAYOUT,
  calculatePeakPay,
  calculateReturnPay,
  calculateRiderPayout,
  calculateTripPayout,
  computeSettlementBreakdown,
  hasSettlementActivity,
  isInPeakWindow,
  payoutConfigFromRow,
  stripReturnPayOnCancel,
  validatePeakPayConfig,
  validateRiderBaseUpdate,
  validateRiderPayoutConfig,
  type RiderPayoutConfig,
} from '@/lib/riderPayout';
import {
  calculateDeliveryFee,
  type DeliveryFeeConfig,
} from '@/lib/deliveryFee';

const BASE_CONFIG: RiderPayoutConfig = {
  ...DEFAULT_RIDER_PAYOUT,
  returnPayEnabled: true,
  returnPayPerKm: 5,
};

describe('calculateRiderPayout', () => {
  it('pays the rider base pair at <=2 km, above 2 km, and at the 2 km boundary', () => {
    expect(calculateRiderPayout(0)).toBe(20);
    expect(calculateRiderPayout(1.5)).toBe(20);
    expect(calculateRiderPayout(2.0)).toBe(20);
    expect(calculateRiderPayout(2.01)).toBe(24);
    expect(calculateRiderPayout(2.1)).toBe(25);
    expect(calculateRiderPayout(3.3)).toBe(40);
    expect(calculateRiderPayout(5.01)).toBe(60);
    expect(calculateRiderPayout(7.2)).toBe(86);
    expect(calculateRiderPayout(210)).toBe(2520);
  });

  it('uses only the rider base config and ignores the customer delivery charge config', () => {
    const customer: DeliveryFeeConfig = { flatUpTo2Km: 55, perKmAbove2: 30 };
    const rider: RiderPayoutConfig = {
      ...BASE_CONFIG,
      flatUpTo2Km: 30,
      perKmAbove2: 20,
    };

    expect(calculateDeliveryFee(1, customer)).toBe(55);
    expect(calculateDeliveryFee(3.3, customer)).toBe(99);
    expect(calculateRiderPayout(1, rider)).toBe(30);
    expect(calculateRiderPayout(3.3, rider)).toBe(66);

    const tripBefore = calculateTripPayout(3.3, rider, {
      placedAt: '2026-12-22T14:00:00.000Z',
    });
    const changedCustomer: DeliveryFeeConfig = { flatUpTo2Km: 10, perKmAbove2: 5 };
    expect(calculateDeliveryFee(3.3, changedCustomer)).toBe(17);
    expect(calculateRiderPayout(1, rider)).toBe(30);
    expect(calculateRiderPayout(3.3, rider)).toBe(66);
    expect(calculateTripPayout(3.3, rider, { placedAt: '2026-12-22T14:00:00.000Z' })).toEqual(tripBefore);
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
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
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
      ...DEFAULT_RIDER_PAYOUT,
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

describe('isInPeakWindow & calculatePeakPay', () => {
  it('evaluates IST boundaries with start inclusive and end exclusive', () => {
    // 19:00 IST = 13:30 UTC; 21:00 IST = 15:30 UTC
    expect(isInPeakWindow('2026-12-22T13:29:59.000Z', '19:00', '21:00')).toBe(false);
    expect(isInPeakWindow('2026-12-22T13:30:00.000Z', '19:00', '21:00')).toBe(true);
    expect(isInPeakWindow('2026-12-22T15:29:59.000Z', '19:00', '21:00')).toBe(true);
    expect(isInPeakWindow('2026-12-22T15:30:00.000Z', '19:00', '21:00')).toBe(false);
  });

  it('handles midnight-adjacent IST boundaries deterministically without 24:00 quirks', () => {
    // 00:00 IST = 18:30 UTC previous day; 23:59 IST = 18:29 UTC same day
    expect(isInPeakWindow('2026-12-21T18:29:59.000Z', '00:00', '02:00')).toBe(false);
    expect(isInPeakWindow('2026-12-21T18:30:00.000Z', '00:00', '02:00')).toBe(true);
    expect(isInPeakWindow('2026-12-22T18:28:59.000Z', '22:00', '23:59')).toBe(true);
    expect(isInPeakWindow('2026-12-22T18:29:00.000Z', '22:00', '23:59')).toBe(false);
    expect(isInPeakWindow('2026-12-22T18:30:00.000Z', '22:00', '23:59')).toBe(false);
  });

  it('returns false on invalid or inverted windows', () => {
    expect(isInPeakWindow('2026-12-22T14:00:00.000Z', null, null)).toBe(false);
    expect(isInPeakWindow('2026-12-22T14:00:00.000Z', '21:00', '19:00')).toBe(false);
    expect(isInPeakWindow('2026-12-22T14:00:00.000Z', '19:00', '19:00')).toBe(false);
    expect(isInPeakWindow('2026-12-22T14:00:00.000Z', '19:00', '24:00')).toBe(false);
    expect(isInPeakWindow('not-a-date', '19:00', '21:00')).toBe(false);
  });

  it('computes calculatePeakPay and calculateTripPayout inside/outside window and respects frozenPeakPay', () => {
    const cfg: RiderPayoutConfig = {
      ...DEFAULT_RIDER_PAYOUT,
      returnPayEnabled: true,
      returnPayPerKm: 3,
      peakPayEnabled: true,
      peakPayStart: '19:00',
      peakPayEnd: '21:00',
      peakPayAmount: 15,
    };
    const insideIst = new Date('2026-12-22T14:00:00.000Z'); // 19:30 IST
    const outsideIst = new Date('2026-12-22T16:00:00.000Z'); // 21:30 IST

    expect(calculatePeakPay(cfg, insideIst)).toBe(15);
    expect(calculatePeakPay(cfg, outsideIst)).toBe(0);
    expect(calculatePeakPay({ ...cfg, peakPayEnabled: false }, insideIst)).toBe(0);

    // 3.3 km -> base 40 + return 10 + peak 15 = 65
    expect(calculateTripPayout(3.3, cfg, { placedAt: insideIst })).toEqual({
      basePay: 40,
      returnPay: 10,
      peakPay: 15,
      total: 65,
    });
    expect(calculateTripPayout(3.3, cfg, { placedAt: outsideIst })).toEqual({
      basePay: 40,
      returnPay: 10,
      peakPay: 0,
      total: 50,
    });
    // Frozen peak pay takes precedence over current config/window
    expect(calculateTripPayout(3.3, { ...cfg, peakPayEnabled: false }, { frozenPeakPay: 20 })).toEqual({
      basePay: 40,
      returnPay: 10,
      peakPay: 20,
      total: 70,
    });
    expect(calculateTripPayout(3.3, cfg, { placedAt: insideIst, frozenPeakPay: 0, includeReturnPay: false })).toEqual({
      basePay: 40,
      returnPay: 0,
      peakPay: 0,
      total: 40,
    });
  });
});

describe('validateRiderPayoutConfig', () => {
  it('accepts the defaults and rejects boundary drops (2 * rate < flat) with rider base messages', () => {
    expect(DEFAULT_RIDER_BASE_CONFIG).toEqual({ flatUpTo2Km: 20, perKmAbove2: 12 });
    expect(validateRiderPayoutConfig(DEFAULT_RIDER_PAYOUT)).toBeNull();
    expect(
      validateRiderPayoutConfig({ ...DEFAULT_RIDER_PAYOUT, flatUpTo2Km: 20, perKmAbove2: 9 }),
    ).toMatch(/rider base pay per-km rate must be at least ₹10\/km/i);
    expect(
      validateRiderPayoutConfig({ ...DEFAULT_RIDER_PAYOUT, flatUpTo2Km: 20, perKmAbove2: 10 }),
    ).toBeNull();
  });

  it('rejects invalid rider base pair values independently with clear messages', () => {
    for (const bad of [{ flatUpTo2Km: 0 }, { flatUpTo2Km: 20.5 }, { flatUpTo2Km: 10001 }]) {
      expect(validateRiderPayoutConfig({ ...DEFAULT_RIDER_PAYOUT, ...bad })).toMatch(
        /rider base pay flat up to 2 km must be a whole number between ₹1 and ₹10,000/i,
      );
    }
    for (const bad of [{ perKmAbove2: 0 }, { perKmAbove2: -1 }, { perKmAbove2: 5.5 }, { perKmAbove2: 1001 }]) {
      expect(validateRiderPayoutConfig({ ...DEFAULT_RIDER_PAYOUT, ...bad })).toMatch(
        /rider base pay per-km rate above 2 km must be a whole number between ₹1 and ₹1,000/i,
      );
    }
    // A valid base pair is unaffected by invalid return/peak fields and vice versa.
    expect(
      validateRiderBaseUpdate(25, 15),
    ).toBeNull();
    expect(
      validateRiderBaseUpdate(undefined, 15),
    ).toBe('Both rider base pay rate fields are required together.');
    expect(
      validateRiderBaseUpdate(25, undefined),
    ).toBe('Both rider base pay rate fields are required together.');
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

  it('validates peak pay windows and amounts', () => {
    expect(
      validatePeakPayConfig({
        peakPayEnabled: true,
        peakPayStart: '19:00',
        peakPayEnd: '22:00',
        peakPayAmount: 15,
      }),
    ).toBeNull();

    expect(
      validatePeakPayConfig({
        peakPayEnabled: true,
        peakPayStart: null,
        peakPayEnd: '22:00',
        peakPayAmount: 15,
      }),
    ).toMatch(/both peak pay start and end/i);

    expect(
      validatePeakPayConfig({
        peakPayEnabled: true,
        peakPayStart: null,
        peakPayEnd: null,
        peakPayAmount: 15,
      }),
    ).toMatch(/start and end times are required/i);

    expect(
      validatePeakPayConfig({
        peakPayEnabled: true,
        peakPayStart: '22:00',
        peakPayEnd: '19:00',
        peakPayAmount: 15,
      }),
    ).toMatch(/after start time/i);

    expect(
      validatePeakPayConfig({
        peakPayEnabled: true,
        peakPayStart: '19:00',
        peakPayEnd: '19:00',
        peakPayAmount: 15,
      }),
    ).toMatch(/after start time/i);

    expect(
      validatePeakPayConfig({
        peakPayEnabled: true,
        peakPayStart: '19:00',
        peakPayEnd: '24:00',
        peakPayAmount: 15,
      }),
    ).toMatch(/HH:MM/i);

    for (const badAmount of [0, -5, 10.5, 1001, Number.NaN]) {
      expect(
        validatePeakPayConfig({
          peakPayEnabled: true,
          peakPayStart: '19:00',
          peakPayEnd: '22:00',
          peakPayAmount: badAmount,
        }),
      ).toMatch(/between ₹1 and ₹1,000/i);
    }

    expect(
      validatePeakPayConfig({
        peakPayEnabled: false,
        peakPayStart: null,
        peakPayEnd: null,
        peakPayAmount: 0,
      }),
    ).toBeNull();
  });
});

describe('payoutConfigFromRow', () => {
  it('maps rider base DB column names, return pay, and peak pay settings, falling back on invalid rows', () => {
    expect(
      payoutConfigFromRow({
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 5,
        peak_pay_enabled: true,
        peak_pay_start: '19:00',
        peak_pay_end: '22:00',
        peak_pay_amount: 20,
      }),
    ).toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: true,
      returnPayPerKm: 5,
      peakPayEnabled: true,
      peakPayStart: '19:00',
      peakPayEnd: '22:00',
      peakPayAmount: 20,
    });

    // Legacy row without return/peak pay columns uses safe defaults
    expect(
      payoutConfigFromRow({
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
      }),
    ).toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: false,
      returnPayPerKm: 3,
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
    });

    // Invalid return pay rate falls back safely to return pay off + ₹3/km
    expect(
      payoutConfigFromRow({
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 0,
      }),
    ).toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: false,
      returnPayPerKm: 3,
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
    });

    // Invalid peak pay window/amount falls back safely to peak pay off without breaking return pay
    expect(
      payoutConfigFromRow({
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 5,
        peak_pay_enabled: true,
        peak_pay_start: '22:00',
        peak_pay_end: '19:00',
        peak_pay_amount: 20,
      }),
    ).toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: true,
      returnPayPerKm: 5,
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
    });

    expect(
      payoutConfigFromRow({
        rider_base_flat_upto_2_km: 25,
        rider_base_per_km_above_2: 15,
        return_pay_enabled: true,
        return_pay_per_km: 3.5,
        peak_pay_enabled: true,
        peak_pay_start: '19:00',
        peak_pay_end: '22:00',
        peak_pay_amount: 0,
      }),
    ).toEqual({
      flatUpTo2Km: 25,
      perKmAbove2: 15,
      returnPayEnabled: false,
      returnPayPerKm: 3,
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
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

  it('ignores customer delivery charge columns and falls back on an invalid rider base pair', () => {
    expect(
      payoutConfigFromRow({
        delivery_flat_upto_2_km: 40,
        delivery_per_km_above_2: 25,
        rider_base_flat_upto_2_km: 30,
        rider_base_per_km_above_2: 20,
      }),
    ).toEqual({
      ...DEFAULT_RIDER_PAYOUT,
      flatUpTo2Km: 30,
      perKmAbove2: 20,
    });

    expect(
      payoutConfigFromRow({
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 9,
      }),
    ).toEqual(DEFAULT_RIDER_PAYOUT);
  });
});

describe('stripReturnPayOnCancel', () => {
  it('drops return pay and peak pay and restores base pay when breakdown is present', () => {
    expect(stripReturnPayOnCancel({ rider_base_pay: 40, rider_earning: 65 })).toEqual({
      rider_return_pay: 0,
      rider_peak_pay: 0,
      rider_earning: 40,
    });
  });

  it('treats stored payout as base pay on legacy orders without breakdown', () => {
    expect(stripReturnPayOnCancel({ rider_base_pay: null, rider_earning: 40 })).toEqual({
      rider_return_pay: 0,
      rider_peak_pay: 0,
      rider_earning: 40,
    });
    expect(stripReturnPayOnCancel({ rider_base_pay: null, rider_earning: null })).toEqual({
      rider_return_pay: 0,
      rider_peak_pay: 0,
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

describe('computeSettlementBreakdown', () => {
  it('falls back missing stored earnings to the rider payout config default, never the customer charge default', () => {
    const breakdown = computeSettlementBreakdown([
      {
        rider_earning: null,
        rider_base_pay: null,
        rider_return_pay: null,
        rider_peak_pay: null,
        distance_km: 3.3,
      },
    ]);
    expect(breakdown.deliveredEarnings).toBe(40);
    expect(breakdown.deliveredBasePay).toBe(40);
  });

  it('sums delivered base, return, and peak pay components and falls back legacy rows to base pay', () => {
    const result = computeSettlementBreakdown(
      [
        {
          rider_earning: 59,
          rider_base_pay: 32,
          rider_return_pay: 12,
          rider_peak_pay: 15,
          distance_km: 4,
        },
        // Legacy row with no breakdown columns -> stored earning is base pay
        {
          rider_earning: 40,
          rider_base_pay: null,
          rider_return_pay: null,
          rider_peak_pay: null,
          distance_km: 3,
        },
        // Legacy row with no earning or breakdown -> distance slab fallback is base pay
        {
          rider_earning: null,
          rider_base_pay: null,
          rider_return_pay: null,
          rider_peak_pay: null,
          distance_km: 4,
        },
      ],
      [{ rider_earning: 25 }],
      [{ status: 'returned', return_leg_earning: 20, penalty_amount: 10 }],
      {
        ...DEFAULT_RIDER_PAYOUT,
        flatUpTo2Km: 20,
        perKmAbove2: 12,
        returnPayEnabled: true,
        returnPayPerKm: 3,
        peakPayEnabled: true,
        peakPayStart: '18:00',
        peakPayEnd: '22:00',
        peakPayAmount: 15,
      },
    );

    expect(result).toEqual({
      deliveredEarnings: 59 + 40 + 48,
      deliveredBasePay: 32 + 40 + 48,
      deliveredReturnPay: 12,
      deliveredPeakPay: 15,
      cancelledLegEarnings: 25,
      returnLegEarnings: 20,
      penaltyTotal: 10,
      netTotal: 59 + 40 + 48 + 25 + 20 - 10,
    });
  });
});

describe('rider payout default config separation from customer delivery env', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.resetModules();
  });

  it('builds DEFAULT_RIDER_PAYOUT from rider base env/defaults, not customer delivery env', async () => {
    process.env.DELIVERY_FLAT_UPTO_2KM = '55';
    process.env.DELIVERY_PER_KM_ABOVE_2 = '30';
    delete process.env.RIDER_BASE_FLAT_UPTO_2KM;
    delete process.env.RIDER_BASE_PER_KM_ABOVE_2;
    vi.resetModules();

    const riderMod = await import('@/lib/riderPayout');
    const feeMod = await import('@/lib/deliveryFee');

    expect(feeMod.DEFAULT_DELIVERY_FEE_CONFIG).toEqual({ flatUpTo2Km: 55, perKmAbove2: 30 });
    expect(riderMod.DEFAULT_RIDER_PAYOUT).toMatchObject({ flatUpTo2Km: 20, perKmAbove2: 12 });
    const breakdown = riderMod.computeSettlementBreakdown([
      { rider_earning: null, distance_km: 1.5 },
    ]);
    expect(breakdown.deliveredEarnings).toBe(20);
  });

  it('reads the rider base env pair independently of the customer delivery env', async () => {
    process.env.DELIVERY_FLAT_UPTO_2KM = '55';
    process.env.DELIVERY_PER_KM_ABOVE_2 = '30';
    process.env.RIDER_BASE_FLAT_UPTO_2KM = '25';
    process.env.RIDER_BASE_PER_KM_ABOVE_2 = '15';
    vi.resetModules();

    const riderMod = await import('@/lib/riderPayout');
    expect(riderMod.DEFAULT_RIDER_PAYOUT).toMatchObject({ flatUpTo2Km: 25, perKmAbove2: 15 });
  });
});

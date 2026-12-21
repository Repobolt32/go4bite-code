import {
  DEFAULT_DELIVERY_FEE_CONFIG,
  calculateDeliveryFee,
  deliveryFeeConfigFromRow,
  validateDeliveryFeeConfig,
  type DeliveryFeeConfig,
} from '@/lib/deliveryFee';

export const DEFAULT_RETURN_PAY_ENABLED = false;
export const DEFAULT_RETURN_PAY_PER_KM = 3;
const MAX_RETURN_PAY_PER_KM = 1000;

export interface RiderPayoutConfig extends DeliveryFeeConfig {
  returnPayEnabled: boolean;
  returnPayPerKm: number;
}

export const DEFAULT_RIDER_PAYOUT: RiderPayoutConfig = {
  ...DEFAULT_DELIVERY_FEE_CONFIG,
  returnPayEnabled: DEFAULT_RETURN_PAY_ENABLED,
  returnPayPerKm: DEFAULT_RETURN_PAY_PER_KM,
};

export interface TripPayoutBreakdown {
  basePay: number;
  returnPay: number;
  peakPay: number;
  total: number;
}

function assertValidDistance(distanceKm: number): void {
  if (typeof distanceKm !== 'number' || !Number.isFinite(distanceKm) || distanceKm < 0) {
    throw new RangeError(`Invalid delivery distance: ${distanceKm}. Distance must be a non-negative finite number.`);
  }
}

/**
 * Base pay for a single delivery leg (flat up to 2 km, per-km above 2 km).
 * Return leg pay for cancelled-after-pickup food handback uses this directly
 * and must never include return pay or peak pay.
 */
export function calculateRiderPayout(
  distanceKm: number,
  config: DeliveryFeeConfig = DEFAULT_RIDER_PAYOUT,
): number {
  return calculateDeliveryFee(distanceKm, config);
}

/**
 * Return pay for the symmetric return distance from the final drop point back
 * to the restaurant. Applies at every distance with nearest-rupee rounding.
 */
export function calculateReturnPay(
  distanceKm: number,
  config: RiderPayoutConfig = DEFAULT_RIDER_PAYOUT,
): number {
  assertValidDistance(distanceKm);
  if (!config.returnPayEnabled) return 0;
  return Math.round(distanceKm * config.returnPayPerKm);
}

/**
 * Solo trip payout breakdown frozen at placement: base pay + return pay + peak pay (0 in #178).
 */
export function calculateTripPayout(
  distanceKm: number,
  config: RiderPayoutConfig = DEFAULT_RIDER_PAYOUT,
): TripPayoutBreakdown {
  const basePay = calculateRiderPayout(distanceKm, config);
  const returnPay = calculateReturnPay(distanceKm, config);
  const peakPay = 0;
  return {
    basePay,
    returnPay,
    peakPay,
    total: basePay + returnPay + peakPay,
  };
}

/**
 * Strip return pay on stage-3 post-pickup cancellation so the order pays base
 * pay only. Legacy orders without breakdown treat stored rider_earning as base pay.
 */
export function stripReturnPayOnCancel(order: {
  rider_base_pay?: number | null;
  rider_earning?: number | null;
}): { rider_return_pay: number; rider_earning?: number } {
  if (order.rider_base_pay != null) {
    return {
      rider_return_pay: 0,
      rider_earning: Number(order.rider_base_pay),
    };
  }
  if (order.rider_earning != null) {
    return {
      rider_return_pay: 0,
      rider_earning: Number(order.rider_earning),
    };
  }
  return { rider_return_pay: 0 };
}

export interface SettlementReturnRow { status?: string | null; return_leg_earning?: number | null; penalty_amount?: number | null; }

export interface UnappliedPenaltyRow { penalty_amount?: number | null; }

export interface SettlementBreakdown {
  deliveredEarnings: number;
  cancelledLegEarnings: number;
  returnLegEarnings: number;
  penaltyTotal: number;
  netTotal: number;
}

export function computeSettlementBreakdown(
  delivered: Array<{ rider_earning?: number | null; distance_km?: number | null }>,
  cancelledAfterPickup: Array<{ rider_earning?: number | null }> = [],
  returns: SettlementReturnRow[] = [],
  payoutConfig: DeliveryFeeConfig = DEFAULT_RIDER_PAYOUT,
): SettlementBreakdown {
  let deliveredEarnings = 0;
  for (const o of delivered) {
    deliveredEarnings +=
      o.rider_earning ?? (o.distance_km != null ? calculateRiderPayout(o.distance_km, payoutConfig) : 0);
  }

  const cancelledLegEarnings = cancelledAfterPickup.reduce(
    (sum, o) => sum + Number(o.rider_earning ?? 0),
    0,
  );

  let returnLegEarnings = 0;
  let penaltyTotal = 0;
  for (const r of returns) {
    if (r.status === 'returned') returnLegEarnings += Number(r.return_leg_earning ?? 0);
    penaltyTotal += Number(r.penalty_amount ?? 0);
  }

  return {
    deliveredEarnings,
    cancelledLegEarnings,
    returnLegEarnings,
    penaltyTotal,
    netTotal: deliveredEarnings + cancelledLegEarnings + returnLegEarnings - penaltyTotal,
  };
}

export function hasSettlementActivity(
  delivered: ReadonlyArray<{ rider_earning?: number | null; distance_km?: number | null }>,
  cancelledAfterPickup: ReadonlyArray<{ rider_earning?: number | null }> = [],
  returns: ReadonlyArray<SettlementReturnRow> = [],
  unappliedPenalties: ReadonlyArray<UnappliedPenaltyRow> = [],
): boolean {
  if (delivered.length > 0) return true;
  if (cancelledAfterPickup.some((o) => Number(o.rider_earning ?? 0) !== 0)) return true;
  if (returns.some((r) => r.status === 'returned' && Number(r.return_leg_earning ?? 0) !== 0)) return true;
  // Penalties are rider-wide, not week-scoped: a penalty-only week (even with
  // zero deliveries) is settleable so the debt can be recorded.
  return unappliedPenalties.some((p) => Number(p.penalty_amount ?? 0) > 0);
}

export function validateReturnPayConfig(
  config: Pick<RiderPayoutConfig, 'returnPayEnabled' | 'returnPayPerKm'>,
): string | null {
  if (typeof config.returnPayEnabled !== 'boolean') {
    return 'Return pay toggle must be enabled or disabled.';
  }
  if (
    !Number.isInteger(config.returnPayPerKm) ||
    config.returnPayPerKm < 1 ||
    config.returnPayPerKm > MAX_RETURN_PAY_PER_KM
  ) {
    return 'Return pay rate must be a whole number between ₹1 and ₹1,000/km.';
  }
  return null;
}

export function validateRiderPayoutConfig(config: RiderPayoutConfig): string | null {
  return validateDeliveryFeeConfig(config) ?? validateReturnPayConfig(config);
}

export function payoutConfigFromRow(
  row: Record<string, unknown> | null | undefined,
): RiderPayoutConfig {
  const feeConfig = deliveryFeeConfigFromRow(row);
  if (!row) {
    return {
      ...feeConfig,
      returnPayEnabled: DEFAULT_RETURN_PAY_ENABLED,
      returnPayPerKm: DEFAULT_RETURN_PAY_PER_KM,
    };
  }

  const rawEnabled = row.return_pay_enabled;
  const rawRate = row.return_pay_per_km;

  if (rawEnabled !== undefined && rawEnabled !== null && typeof rawEnabled !== 'boolean') {
    return {
      ...feeConfig,
      returnPayEnabled: DEFAULT_RETURN_PAY_ENABLED,
      returnPayPerKm: DEFAULT_RETURN_PAY_PER_KM,
    };
  }

  const enabled = rawEnabled === true;

  if (rawRate === undefined || rawRate === null || rawRate === '') {
    return {
      ...feeConfig,
      returnPayEnabled: false,
      returnPayPerKm: DEFAULT_RETURN_PAY_PER_KM,
    };
  }

  const parsedRate = typeof rawRate === 'boolean' ? Number.NaN : Number(rawRate);
  if (!Number.isInteger(parsedRate) || parsedRate < 1 || parsedRate > MAX_RETURN_PAY_PER_KM) {
    return {
      ...feeConfig,
      returnPayEnabled: DEFAULT_RETURN_PAY_ENABLED,
      returnPayPerKm: DEFAULT_RETURN_PAY_PER_KM,
    };
  }

  return {
    ...feeConfig,
    returnPayEnabled: enabled,
    returnPayPerKm: parsedRate,
  };
}

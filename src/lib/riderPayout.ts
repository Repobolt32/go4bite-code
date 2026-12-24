import {
  calculateRatePair,
  defaultRatePairFromEnv,
  pickRateValue,
  validateRatePair,
  validateRatePairUpdate,
  type FlatPerKmRate,
} from '@/lib/ratePair';

export const DEFAULT_RETURN_PAY_ENABLED = false;
export const DEFAULT_RETURN_PAY_PER_KM = 3;
const MAX_RETURN_PAY_PER_KM = 1000;

export const DEFAULT_PEAK_PAY_ENABLED = false;
export const DEFAULT_PEAK_PAY_START: string | null = null;
export const DEFAULT_PEAK_PAY_END: string | null = null;
export const DEFAULT_PEAK_PAY_AMOUNT = 0;
const MAX_PEAK_PAY_AMOUNT = 1000;

const IST_OFFSET_MS = 330 * 60 * 1000;
const TIME_24H_RE = /^([01][0-9]|2[0-3]):([0-5][0-9])$/;

export interface RiderPayoutConfig extends FlatPerKmRate {
  returnPayEnabled: boolean;
  returnPayPerKm: number;
  peakPayEnabled: boolean;
  peakPayStart: string | null;
  peakPayEnd: string | null;
  peakPayAmount: number;
}

export const DEFAULT_RIDER_BASE_CONFIG: FlatPerKmRate = defaultRatePairFromEnv({
  logTag: 'riderPayout',
  flatEnv: 'RIDER_BASE_FLAT_UPTO_2KM',
  perKmEnv: 'RIDER_BASE_PER_KM_ABOVE_2',
  defaultFlat: 20,
  defaultPerKm: 12,
});

export const DEFAULT_RIDER_PAYOUT: RiderPayoutConfig = {
  ...DEFAULT_RIDER_BASE_CONFIG,
  returnPayEnabled: DEFAULT_RETURN_PAY_ENABLED,
  returnPayPerKm: DEFAULT_RETURN_PAY_PER_KM,
  peakPayEnabled: DEFAULT_PEAK_PAY_ENABLED,
  peakPayStart: DEFAULT_PEAK_PAY_START,
  peakPayEnd: DEFAULT_PEAK_PAY_END,
  peakPayAmount: DEFAULT_PEAK_PAY_AMOUNT,
};

export interface TripPayoutBreakdown {
  basePay: number;
  returnPay: number;
  peakPay: number;
  total: number;
}

export interface CalculateTripPayoutOptions {
  includeReturnPay?: boolean;
  placedAt?: Date | string;
  frozenPeakPay?: number | null;
}

function assertValidDistance(distanceKm: number): void {
  if (typeof distanceKm !== 'number' || !Number.isFinite(distanceKm) || distanceKm < 0) {
    throw new RangeError(`Invalid delivery distance: ${distanceKm}. Distance must be a non-negative finite number.`);
  }
}

function parseTimeMinutes(value: string | null | undefined): number | null {
  if (typeof value !== 'string') return null;
  const match = TIME_24H_RE.exec(value);
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Check whether `placedAt` falls inside the single daily IST peak window
 * (`start <= istTime < end`, start inclusive, end exclusive). Uses deterministic
 * UTC+330 min arithmetic to avoid Intl `24:00` midnight quirks.
 */
export function isInPeakWindow(
  placedAt: Date | string,
  start: string | null,
  end: string | null,
): boolean {
  const startMin = parseTimeMinutes(start);
  const endMin = parseTimeMinutes(end);
  if (startMin === null || endMin === null || startMin >= endMin) return false;

  const date = placedAt instanceof Date ? placedAt : new Date(placedAt);
  const utcMs = date.getTime();
  if (!Number.isFinite(utcMs)) return false;

  const ist = new Date(utcMs + IST_OFFSET_MS);
  const minuteOfDay = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return minuteOfDay >= startMin && minuteOfDay < endMin;
}

/**
 * Fixed per-order peak bonus when peak pay is enabled and `placedAt` falls
 * inside the configured IST peak window.
 */
export function calculatePeakPay(
  config: Pick<RiderPayoutConfig, 'peakPayEnabled' | 'peakPayStart' | 'peakPayEnd' | 'peakPayAmount'>,
  placedAt: Date | string = new Date(),
): number {
  if (!config.peakPayEnabled) return 0;
  if (
    !Number.isInteger(config.peakPayAmount) ||
    config.peakPayAmount < 1 ||
    config.peakPayAmount > MAX_PEAK_PAY_AMOUNT
  ) {
    return 0;
  }
  return isInPeakWindow(placedAt, config.peakPayStart, config.peakPayEnd)
    ? config.peakPayAmount
    : 0;
}

/**
 * Base pay for a single delivery leg (flat up to 2 km, per-km above 2 km).
 * Return leg pay for cancelled-after-pickup food handback uses this directly
 * and must never include return pay or peak pay.
 */
export function calculateRiderPayout(
  distanceKm: number,
  config: FlatPerKmRate = DEFAULT_RIDER_PAYOUT,
): number {
  return calculateRatePair(distanceKm, config);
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
 * Trip payout breakdown: base pay + return pay (unless suppressed) + peak pay
 * (frozen override when supplied, else evaluated from placement time in IST).
 */
export function calculateTripPayout(
  distanceKm: number,
  config: RiderPayoutConfig = DEFAULT_RIDER_PAYOUT,
  options?: CalculateTripPayoutOptions,
): TripPayoutBreakdown {
  const basePay = calculateRiderPayout(distanceKm, config);
  const returnPay = options?.includeReturnPay === false ? 0 : calculateReturnPay(distanceKm, config);
  const rawFrozen = options?.frozenPeakPay;
  const peakPay =
    rawFrozen != null && Number.isFinite(Number(rawFrozen)) && Number(rawFrozen) >= 0
      ? Number(rawFrozen)
      : calculatePeakPay(config, options?.placedAt);
  return {
    basePay,
    returnPay,
    peakPay,
    total: basePay + returnPay + peakPay,
  };
}

/**
 * Strip return pay and peak pay on stage-3 post-pickup cancellation so the order
 * pays base pay only. Legacy orders without breakdown treat stored rider_earning
 * as base pay.
 */
export function stripReturnPayOnCancel(order: {
  rider_base_pay?: number | null;
  rider_earning?: number | null;
}): { rider_return_pay: number; rider_peak_pay: number; rider_earning?: number } {
  if (order.rider_base_pay != null) {
    return {
      rider_return_pay: 0,
      rider_peak_pay: 0,
      rider_earning: Number(order.rider_base_pay),
    };
  }
  if (order.rider_earning != null) {
    return {
      rider_return_pay: 0,
      rider_peak_pay: 0,
      rider_earning: Number(order.rider_earning),
    };
  }
  return { rider_return_pay: 0, rider_peak_pay: 0 };
}

export interface SettlementReturnRow { status?: string | null; return_leg_earning?: number | null; penalty_amount?: number | null; }

export interface UnappliedPenaltyRow { penalty_amount?: number | null; }

export interface SettlementBreakdown {
  deliveredEarnings: number;
  deliveredBasePay: number;
  deliveredReturnPay: number;
  deliveredPeakPay: number;
  cancelledLegEarnings: number;
  returnLegEarnings: number;
  penaltyTotal: number;
  netTotal: number;
}

export interface SettlementDeliveredRow {
  rider_earning?: number | null;
  rider_base_pay?: number | null;
  rider_return_pay?: number | null;
  rider_peak_pay?: number | null;
  distance_km?: number | null;
}

export function computeSettlementBreakdown(
  delivered: SettlementDeliveredRow[],
  cancelledAfterPickup: Array<{ rider_earning?: number | null }> = [],
  returns: SettlementReturnRow[] = [],
  payoutConfig: FlatPerKmRate = DEFAULT_RIDER_PAYOUT,
): SettlementBreakdown {
  let deliveredEarnings = 0;
  let deliveredBasePay = 0;
  let deliveredReturnPay = 0;
  let deliveredPeakPay = 0;

  for (const o of delivered) {
    const orderTotal =
      o.rider_earning ?? (o.distance_km != null ? calculateRiderPayout(o.distance_km, payoutConfig) : 0);
    deliveredEarnings += orderTotal;

    const hasBreakdown =
      o.rider_base_pay != null || o.rider_return_pay != null || o.rider_peak_pay != null;
    if (hasBreakdown) {
      deliveredBasePay += Number(o.rider_base_pay ?? 0);
      deliveredReturnPay += Number(o.rider_return_pay ?? 0);
      deliveredPeakPay += Number(o.rider_peak_pay ?? 0);
    } else {
      deliveredBasePay += Number(orderTotal);
    }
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
    deliveredBasePay,
    deliveredReturnPay,
    deliveredPeakPay,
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

export function validatePeakPayConfig(
  config: Pick<RiderPayoutConfig, 'peakPayEnabled' | 'peakPayStart' | 'peakPayEnd' | 'peakPayAmount'>,
): string | null {
  if (typeof config.peakPayEnabled !== 'boolean') {
    return 'Peak pay toggle must be enabled or disabled.';
  }

  const start = config.peakPayStart === '' ? null : config.peakPayStart;
  const end = config.peakPayEnd === '' ? null : config.peakPayEnd;
  const hasStart = start !== null;
  const hasEnd = end !== null;

  if (hasStart !== hasEnd) {
    return 'Both peak pay start and end times are required together.';
  }

  if (config.peakPayEnabled && (!hasStart || !hasEnd)) {
    return 'Peak pay start and end times are required when peak pay is enabled.';
  }

  if (hasStart && hasEnd) {
    const startMin = parseTimeMinutes(start);
    const endMin = parseTimeMinutes(end);
    if (startMin === null || endMin === null) {
      return 'Peak pay times must use the 24-hour HH:MM format.';
    }
    if (endMin <= startMin) {
      return 'Peak pay end time must be after start time.';
    }
  }

  if (config.peakPayEnabled) {
    if (
      !Number.isInteger(config.peakPayAmount) ||
      config.peakPayAmount < 1 ||
      config.peakPayAmount > MAX_PEAK_PAY_AMOUNT
    ) {
      return 'Peak pay amount must be a whole number between ₹1 and ₹1,000 when peak pay is enabled.';
    }
  } else if (
    !Number.isInteger(config.peakPayAmount) ||
    config.peakPayAmount < 0 ||
    config.peakPayAmount > MAX_PEAK_PAY_AMOUNT
  ) {
    return 'Peak pay amount must be a whole number between ₹0 and ₹1,000.';
  }

  return null;
}

export function validateRiderBaseConfig(config: FlatPerKmRate): string | null {
  return validateRatePair(config, 'rider');
}

export function validateRiderBaseUpdate(flatValue: unknown, perKmValue: unknown): string | null {
  return validateRatePairUpdate(flatValue, perKmValue, 'rider');
}

export function validateRiderPayoutConfig(config: RiderPayoutConfig): string | null {
  return (
    validateRiderBaseConfig(config) ??
    validateReturnPayConfig(config) ??
    validatePeakPayConfig(config)
  );
}

const DEFAULT_RETURN_FIELDS = {
  returnPayEnabled: DEFAULT_RETURN_PAY_ENABLED,
  returnPayPerKm: DEFAULT_RETURN_PAY_PER_KM,
};

const DEFAULT_PEAK_FIELDS = {
  peakPayEnabled: DEFAULT_PEAK_PAY_ENABLED,
  peakPayStart: DEFAULT_PEAK_PAY_START,
  peakPayEnd: DEFAULT_PEAK_PAY_END,
  peakPayAmount: DEFAULT_PEAK_PAY_AMOUNT,
};

function parseReturnPayFromRow(row: Record<string, unknown>) {
  const rawEnabled = row.return_pay_enabled;
  const rawRate = row.return_pay_per_km;

  if (rawEnabled !== undefined && rawEnabled !== null && typeof rawEnabled !== 'boolean') {
    return DEFAULT_RETURN_FIELDS;
  }
  const enabled = rawEnabled === true;

  if (rawRate === undefined || rawRate === null || rawRate === '') {
    return { returnPayEnabled: false, returnPayPerKm: DEFAULT_RETURN_PAY_PER_KM };
  }

  const parsedRate = typeof rawRate === 'boolean' ? Number.NaN : Number(rawRate);
  if (!Number.isInteger(parsedRate) || parsedRate < 1 || parsedRate > MAX_RETURN_PAY_PER_KM) {
    return DEFAULT_RETURN_FIELDS;
  }

  return { returnPayEnabled: enabled, returnPayPerKm: parsedRate };
}

function parsePeakPayFromRow(row: Record<string, unknown>) {
  const rawEnabled = row.peak_pay_enabled;
  if (rawEnabled !== undefined && rawEnabled !== null && typeof rawEnabled !== 'boolean') {
    return DEFAULT_PEAK_FIELDS;
  }
  const enabled = rawEnabled === true;

  const rawStart = row.peak_pay_start;
  const rawEnd = row.peak_pay_end;
  const start = rawStart === undefined || rawStart === null || rawStart === '' ? null : rawStart;
  const end = rawEnd === undefined || rawEnd === null || rawEnd === '' ? null : rawEnd;

  if (start !== null && typeof start !== 'string') return DEFAULT_PEAK_FIELDS;
  if (end !== null && typeof end !== 'string') return DEFAULT_PEAK_FIELDS;
  if ((start === null) !== (end === null)) return DEFAULT_PEAK_FIELDS;

  if (start !== null && end !== null) {
    const startMin = parseTimeMinutes(start);
    const endMin = parseTimeMinutes(end);
    if (startMin === null || endMin === null || startMin >= endMin) {
      return DEFAULT_PEAK_FIELDS;
    }
  }

  const rawAmount = row.peak_pay_amount;
  const amount =
    rawAmount === undefined || rawAmount === null || rawAmount === ''
      ? 0
      : typeof rawAmount === 'boolean'
        ? Number.NaN
        : Number(rawAmount);
  if (!Number.isInteger(amount) || amount < 0 || amount > MAX_PEAK_PAY_AMOUNT) {
    return DEFAULT_PEAK_FIELDS;
  }

  if (enabled && (start === null || end === null || amount < 1)) {
    return DEFAULT_PEAK_FIELDS;
  }

  return {
    peakPayEnabled: enabled,
    peakPayStart: start,
    peakPayEnd: end,
    peakPayAmount: amount,
  };
}

export function payoutConfigFromRow(
  row: Record<string, unknown> | null | undefined,
): RiderPayoutConfig {
  if (!row) {
    return {
      ...DEFAULT_RIDER_PAYOUT,
      ...DEFAULT_RETURN_FIELDS,
      ...DEFAULT_PEAK_FIELDS,
    };
  }

  const baseCandidate: FlatPerKmRate = {
    flatUpTo2Km: pickRateValue(row.rider_base_flat_upto_2_km, DEFAULT_RIDER_BASE_CONFIG.flatUpTo2Km),
    perKmAbove2: pickRateValue(row.rider_base_per_km_above_2, DEFAULT_RIDER_BASE_CONFIG.perKmAbove2),
  };
  const base =
    validateRiderBaseConfig(baseCandidate) === null
      ? baseCandidate
      : { ...DEFAULT_RIDER_BASE_CONFIG };

  return {
    ...base,
    ...parseReturnPayFromRow(row),
    ...parsePeakPayFromRow(row),
  };
}

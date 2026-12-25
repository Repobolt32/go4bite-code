import { logger } from '@/lib/logger';

export interface FlatPerKmRate {
  flatUpTo2Km: number;
  perKmAbove2: number;
}

export type RatePairRole = 'customer' | 'rider';

export const MAX_FLAT_RATE_UPTO_2KM = 10000;
export const MAX_PER_KM_RATE_ABOVE_2 = 1000;

const RATE_PAIR_COPY: Record<
  RatePairRole,
  {
    flatLabel: string;
    perKmLabel: string;
    minimumRateLabel: string;
    dropClause: string;
    halfPairMessage: string;
  }
> = {
  customer: {
    flatLabel: 'Flat charge up to 2 km',
    perKmLabel: 'Per-km rate above 2 km',
    minimumRateLabel: 'Per-km rate',
    dropClause: 'the charge never drops above 2 km',
    halfPairMessage: 'Both delivery rate fields are required together.',
  },
  rider: {
    flatLabel: 'Rider base pay flat up to 2 km',
    perKmLabel: 'Rider base pay per-km rate above 2 km',
    minimumRateLabel: 'Rider base pay per-km rate',
    dropClause: 'the base pay never drops above 2 km',
    halfPairMessage: 'Both rider base pay rate fields are required together.',
  },
};

export function calculateRatePair(distanceKm: number, rate: FlatPerKmRate): number {
  if (typeof distanceKm !== 'number' || !Number.isFinite(distanceKm) || distanceKm < 0) {
    throw new RangeError(`Invalid delivery distance: ${distanceKm}. Distance must be a non-negative finite number.`);
  }
  if (distanceKm <= 2) return rate.flatUpTo2Km;
  return Math.round(distanceKm * rate.perKmAbove2);
}

export function validateRatePair(rate: FlatPerKmRate, role: RatePairRole): string | null {
  const copy = RATE_PAIR_COPY[role];
  if (
    !Number.isInteger(rate.flatUpTo2Km) ||
    rate.flatUpTo2Km < 1 ||
    rate.flatUpTo2Km > MAX_FLAT_RATE_UPTO_2KM
  ) {
    return `${copy.flatLabel} must be a whole number between ₹1 and ₹10,000.`;
  }
  if (
    !Number.isInteger(rate.perKmAbove2) ||
    rate.perKmAbove2 < 1 ||
    rate.perKmAbove2 > MAX_PER_KM_RATE_ABOVE_2
  ) {
    return `${copy.perKmLabel} must be a whole number between ₹1 and ₹1,000.`;
  }
  if (2 * rate.perKmAbove2 < rate.flatUpTo2Km) {
    const minRate = Math.ceil(rate.flatUpTo2Km / 2);
    return `${copy.minimumRateLabel} must be at least ₹${minRate}/km so ${copy.dropClause}.`;
  }
  return null;
}

export function validateRatePairUpdate(
  flatValue: unknown,
  perKmValue: unknown,
  role: RatePairRole,
): string | null {
  const hasFlat = flatValue !== undefined;
  const hasPerKm = perKmValue !== undefined;
  if (!hasFlat && !hasPerKm) return null;
  if (hasFlat !== hasPerKm) return RATE_PAIR_COPY[role].halfPairMessage;
  return validateRatePair(
    { flatUpTo2Km: flatValue as number, perKmAbove2: perKmValue as number },
    role,
  );
}

export function pickRateValue(rowValue: unknown, fallback: number): number {
  if (rowValue === null || rowValue === undefined || rowValue === '') return fallback;
  const n = Number(rowValue);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function envInt(name: string, fallback: number, min: number, max: number, logTag: string): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed) || parsed < min || parsed > max) {
    logger.warn(`[${logTag}] invalid ${name}="${raw}", falling back to default ${fallback}`);
    return fallback;
  }
  return parsed;
}

export function defaultRatePairFromEnv(options: {
  logTag: string;
  flatEnv: string;
  perKmEnv: string;
  defaultFlat: number;
  defaultPerKm: number;
}): FlatPerKmRate {
  const flatUpTo2Km = envInt(
    options.flatEnv,
    options.defaultFlat,
    1,
    MAX_FLAT_RATE_UPTO_2KM,
    options.logTag,
  );
  const perKmAbove2 = envInt(
    options.perKmEnv,
    options.defaultPerKm,
    1,
    MAX_PER_KM_RATE_ABOVE_2,
    options.logTag,
  );
  if (2 * perKmAbove2 < flatUpTo2Km) {
    logger.warn(
      `[${options.logTag}] env pair (${flatUpTo2Km}, ${perKmAbove2}) violates 2*rate >= flat; falling back to (${options.defaultFlat}, ${options.defaultPerKm})`,
    );
    return { flatUpTo2Km: options.defaultFlat, perKmAbove2: options.defaultPerKm };
  }
  return { flatUpTo2Km, perKmAbove2 };
}

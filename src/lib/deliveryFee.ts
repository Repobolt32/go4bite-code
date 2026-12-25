import {
  calculateRatePair,
  defaultRatePairFromEnv,
  pickRateValue,
  validateRatePair,
  validateRatePairUpdate,
  type FlatPerKmRate,
} from '@/lib/ratePair';

export type DeliveryFeeConfig = FlatPerKmRate;

export const DEFAULT_DELIVERY_FEE_CONFIG: DeliveryFeeConfig = defaultRatePairFromEnv({
  logTag: 'deliveryFee',
  flatEnv: 'DELIVERY_FLAT_UPTO_2KM',
  perKmEnv: 'DELIVERY_PER_KM_ABOVE_2',
  defaultFlat: 20,
  defaultPerKm: 12,
});

export function calculateDeliveryFee(
  distanceKm: number,
  config: DeliveryFeeConfig = DEFAULT_DELIVERY_FEE_CONFIG,
): number {
  return calculateRatePair(distanceKm, config);
}

export function validateDeliveryFeeConfig(config: DeliveryFeeConfig): string | null {
  return validateRatePair(config, 'customer');
}

export function validateDeliveryFeeUpdate(flatValue: unknown, perKmValue: unknown): string | null {
  return validateRatePairUpdate(flatValue, perKmValue, 'customer');
}

export function deliveryFeeConfigFromRow(
  row: Record<string, unknown> | null | undefined,
): DeliveryFeeConfig {
  if (!row) return { ...DEFAULT_DELIVERY_FEE_CONFIG };
  const candidate: DeliveryFeeConfig = {
    flatUpTo2Km: pickRateValue(row.delivery_flat_upto_2_km, DEFAULT_DELIVERY_FEE_CONFIG.flatUpTo2Km),
    perKmAbove2: pickRateValue(row.delivery_per_km_above_2, DEFAULT_DELIVERY_FEE_CONFIG.perKmAbove2),
  };
  return validateDeliveryFeeConfig(candidate) === null
    ? candidate
    : { ...DEFAULT_DELIVERY_FEE_CONFIG };
}

import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import { supabaseAdmin } from '../support/db';
import { calculateDeliveryFee } from '@/lib/deliveryFee';
import { getDeliveryFeeConfig } from '@/lib/deliveryFeeConfig';
import { calculateTripPayout } from '@/lib/riderPayout';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';

const PRE_MIGRATION_UNIFIED_FLAT = 20;
const PRE_MIGRATION_UNIFIED_PER_KM = 12;

const EXISTING_ORDER_WITH_BREAKDOWN_ID = '14275f88-ab97-4383-9f75-c565a9847743';
const EXISTING_ORDER_WITHOUT_BREAKDOWN_ID = '9e73461a-2609-44bc-9014-771f9052f19e';
const EXISTING_SETTLEMENT_ID = '91f81f8e-3723-47c0-a849-cdeacaf50ad2';

let appSettingsSnapshot: Array<Record<string, unknown>> = [];

async function restoreAppSettings(): Promise<void> {
  if (appSettingsSnapshot.length === 0) return;
  const { error } = await supabaseAdmin.from('app_settings').upsert(appSettingsSnapshot);
  if (error) throw new Error(`[integration] restore app_settings failed: ${error.message}`);
}

describe('Ticket #186 split delivery charge / rider base payout migration and backfill', () => {
  beforeAll(async () => {
    const { data, error } = await supabaseAdmin.from('app_settings').select('*');
    if (error || !data) {
      throw new Error(`[integration] snapshot app_settings failed: ${error?.message ?? 'no rows'}`);
    }
    appSettingsSnapshot = data as Array<Record<string, unknown>>;
  });

  afterEach(async () => {
    await restoreAppSettings();
  });

  afterAll(async () => {
    await restoreAppSettings();
  });

  it('adds rider base columns and backfills them from the prior unified delivery values', async () => {
    const { data, error } = await supabaseAdmin
      .from('app_settings')
      .select(
        'id, delivery_flat_upto_2_km, delivery_per_km_above_2, rider_base_flat_upto_2_km, rider_base_per_km_above_2',
      )
      .in('id', ['global', '1'])
      .order('id');
    expect(error, error?.message).toBeNull();
    expect(data?.length).toBeGreaterThanOrEqual(2);
    for (const row of data ?? []) {
      expect(Number(row.delivery_flat_upto_2_km)).toBe(PRE_MIGRATION_UNIFIED_FLAT);
      expect(Number(row.delivery_per_km_above_2)).toBe(PRE_MIGRATION_UNIFIED_PER_KM);
      expect(Number(row.rider_base_flat_upto_2_km)).toBe(PRE_MIGRATION_UNIFIED_FLAT);
      expect(Number(row.rider_base_per_km_above_2)).toBe(PRE_MIGRATION_UNIFIED_PER_KM);
    }

    const riderConfig = await getRiderPayoutConfig();
    expect(riderConfig.flatUpTo2Km).toBe(PRE_MIGRATION_UNIFIED_FLAT);
    expect(riderConfig.perKmAbove2).toBe(PRE_MIGRATION_UNIFIED_PER_KM);
    const trip = calculateTripPayout(3.3, {
      ...riderConfig,
      returnPayEnabled: false,
      peakPayEnabled: false,
    });
    expect(trip.basePay).toBe(40);
    expect(trip.total).toBe(40);
  });

  it('enforces the rider base pay check constraint on app_settings', async () => {
    const invalidPairs = [
      { rider_base_flat_upto_2_km: 20, rider_base_per_km_above_2: 9 },
      { rider_base_flat_upto_2_km: 0, rider_base_per_km_above_2: 12 },
      { rider_base_flat_upto_2_km: 10001, rider_base_per_km_above_2: 12 },
      { rider_base_flat_upto_2_km: 20, rider_base_per_km_above_2: 0 },
      { rider_base_flat_upto_2_km: 20, rider_base_per_km_above_2: 1001 },
    ];

    for (const pair of invalidPairs) {
      const { error } = await supabaseAdmin
        .from('app_settings')
        .update(pair)
        .eq('id', 'global');
      expect(error, `expected DB rejection for ${JSON.stringify(pair)}`).toBeTruthy();
      expect(error?.message).toMatch(/chk_app_settings_rider_base_payout|check constraint/i);
    }

    const { error: boundaryError } = await supabaseAdmin
      .from('app_settings')
      .update({ rider_base_flat_upto_2_km: 20, rider_base_per_km_above_2: 10 })
      .eq('id', 'global');
    expect(boundaryError, boundaryError?.message).toBeNull();
  });

  it('keeps customer charge and rider payout readers independent on the real row', async () => {
    const riderBefore = await getRiderPayoutConfig();
    expect(riderBefore.flatUpTo2Km).toBe(PRE_MIGRATION_UNIFIED_FLAT);
    expect(riderBefore.perKmAbove2).toBe(PRE_MIGRATION_UNIFIED_PER_KM);

    const customerUpdate = await supabaseAdmin
      .from('app_settings')
      .update({ delivery_flat_upto_2_km: 30, delivery_per_km_above_2: 20 })
      .eq('id', 'global');
    expect(customerUpdate.error, customerUpdate.error?.message).toBeNull();

    expect(await getRiderPayoutConfig()).toEqual(riderBefore);
    const customerConfig = await getDeliveryFeeConfig();
    expect(customerConfig).toEqual({ flatUpTo2Km: 30, perKmAbove2: 20 });
    expect(calculateDeliveryFee(3.3, customerConfig)).toBe(66);

    const riderUpdate = await supabaseAdmin
      .from('app_settings')
      .update({ rider_base_flat_upto_2_km: 25, rider_base_per_km_above_2: 15 })
      .eq('id', 'global');
    expect(riderUpdate.error, riderUpdate.error?.message).toBeNull();

    const riderAfter = await getRiderPayoutConfig();
    expect(riderAfter.flatUpTo2Km).toBe(25);
    expect(riderAfter.perKmAbove2).toBe(15);
    expect(
      calculateTripPayout(3.3, {
        ...riderAfter,
        returnPayEnabled: false,
        peakPayEnabled: false,
      }).basePay,
    ).toBe(50);
    expect(await getDeliveryFeeConfig()).toEqual({ flatUpTo2Km: 30, perKmAbove2: 20 });
  });

  it('leaves existing orders and settlement history untouched', async () => {
    const { data: breakdownOrder, error: breakdownError } = await supabaseAdmin
      .from('orders')
      .select('delivery_fee, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay')
      .eq('id', EXISTING_ORDER_WITH_BREAKDOWN_ID)
      .single();
    expect(breakdownError, breakdownError?.message).toBeNull();
    expect({
      delivery_fee: Number(breakdownOrder?.delivery_fee),
      rider_earning: Number(breakdownOrder?.rider_earning),
      rider_base_pay: Number(breakdownOrder?.rider_base_pay),
      rider_return_pay: Number(breakdownOrder?.rider_return_pay),
      rider_peak_pay: Number(breakdownOrder?.rider_peak_pay),
    }).toEqual({
      delivery_fee: 20,
      rider_earning: 20,
      rider_base_pay: 20,
      rider_return_pay: 0,
      rider_peak_pay: 0,
    });

    const { data: legacyOrder, error: legacyError } = await supabaseAdmin
      .from('orders')
      .select('delivery_fee, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay')
      .eq('id', EXISTING_ORDER_WITHOUT_BREAKDOWN_ID)
      .single();
    expect(legacyError, legacyError?.message).toBeNull();
    expect({
      delivery_fee: Number(legacyOrder?.delivery_fee),
      rider_earning: Number(legacyOrder?.rider_earning),
      rider_base_pay: legacyOrder?.rider_base_pay,
      rider_return_pay: legacyOrder?.rider_return_pay,
      rider_peak_pay: legacyOrder?.rider_peak_pay,
    }).toEqual({
      delivery_fee: 48,
      rider_earning: 48,
      rider_base_pay: null,
      rider_return_pay: null,
      rider_peak_pay: null,
    });

    const { data: settlement, error: settlementError } = await supabaseAdmin
      .from('rider_settlements')
      .select('total_earnings, delivered_base_pay, delivered_return_pay, delivered_peak_pay')
      .eq('id', EXISTING_SETTLEMENT_ID)
      .single();
    expect(settlementError, settlementError?.message).toBeNull();
    expect({
      total_earnings: Number(settlement?.total_earnings),
      delivered_base_pay: Number(settlement?.delivered_base_pay),
      delivered_return_pay: Number(settlement?.delivered_return_pay),
      delivered_peak_pay: Number(settlement?.delivered_peak_pay),
    }).toEqual({
      total_earnings: 492,
      delivered_base_pay: 0,
      delivered_return_pay: 0,
      delivered_peak_pay: 0,
    });
  });
});

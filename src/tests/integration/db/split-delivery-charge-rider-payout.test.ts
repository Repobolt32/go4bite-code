import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  getOrder,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';
import { calculateDeliveryFee } from '@/lib/deliveryFee';
import { getDeliveryFeeConfig } from '@/lib/deliveryFeeConfig';
import { calculateTripPayout } from '@/lib/riderPayout';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';

const TAG = `IT-SPLITCFG-${uniqueSuffix()}`;

const CUSTOMER_INITIAL = { flat: 31, perKm: 19 } as const;
const RIDER_INITIAL = { flat: 26, perKm: 14 } as const;
const CUSTOMER_CHANGED = { flat: 30, perKm: 20 } as const;
const RIDER_CHANGED = { flat: 33, perKm: 17 } as const;

const ORDER_FIXTURE = {
  deliveryFee: 31,
  riderBasePay: 26,
  riderReturnPay: 9,
  riderPeakPay: 7,
  riderEarning: 42,
} as const;
const SETTLEMENT_FIXTURE = {
  totalDeliveries: 4,
  totalEarnings: 168,
  totalBonus: 12,
  totalAmount: 180,
  deliveredBasePay: 104,
  deliveredReturnPay: 36,
  deliveredPeakPay: 28,
} as const;

let appSettingsSnapshot: Array<Record<string, unknown>> = [];
const createdOrderIds: string[] = [];
const createdSettlementIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function restoreAppSettings(): Promise<void> {
  if (appSettingsSnapshot.length === 0) return;
  const { error } = await supabaseAdmin.from('app_settings').upsert(appSettingsSnapshot);
  if (error) throw new Error(`[integration] restore app_settings failed: ${error.message}`);
}

async function cleanupCreatedRows(): Promise<void> {
  for (const id of createdSettlementIds.splice(0)) {
    await supabaseAdmin.from('rider_settlements').delete().eq('id', id);
  }
  for (const id of createdOrderIds.splice(0)) {
    await deleteOrder(id);
  }
  for (const riderId of createdRiderIds.splice(0)) {
    await deleteRider(riderId);
  }
  for (const phone of phones.splice(0)) {
    await deleteCustomerByPhones([phone]);
  }
}

async function writeRates(update: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin.from('app_settings').update(update).eq('id', 'global');
  if (error) throw new Error(`[integration] update app_settings failed: ${error.message}`);
}

async function writePricing(options: {
  customerFlat: number;
  customerPerKm: number;
  riderFlat: number;
  riderPerKm: number;
}): Promise<void> {
  await writeRates({
    delivery_flat_upto_2_km: options.customerFlat,
    delivery_per_km_above_2: options.customerPerKm,
    rider_base_flat_upto_2_km: options.riderFlat,
    rider_base_per_km_above_2: options.riderPerKm,
    return_pay_enabled: false,
    return_pay_per_km: 3,
    peak_pay_enabled: false,
    peak_pay_start: null,
    peak_pay_end: null,
    peak_pay_amount: 0,
  });
}

describe('Split delivery charge / rider base payout config against real DB', () => {
  beforeAll(async () => {
    const { data, error } = await supabaseAdmin.from('app_settings').select('*');
    if (error || !data) {
      throw new Error(`[integration] snapshot app_settings failed: ${error?.message ?? 'no rows'}`);
    }
    appSettingsSnapshot = data as Array<Record<string, unknown>>;
    if (!appSettingsSnapshot.some((row) => row.id === 'global')) {
      throw new Error('[integration] app_settings global row missing');
    }
  });

  afterEach(async () => {
    await cleanupCreatedRows();
    await restoreAppSettings();
  });

  afterAll(async () => {
    await cleanupCreatedRows();
    await restoreAppSettings();
  });

  it('persists both independent rate pairs and serves customer and rider readers independently', async () => {
    await writePricing({
      customerFlat: CUSTOMER_INITIAL.flat,
      customerPerKm: CUSTOMER_INITIAL.perKm,
      riderFlat: RIDER_INITIAL.flat,
      riderPerKm: RIDER_INITIAL.perKm,
    });

    const { data: row, error } = await supabaseAdmin
      .from('app_settings')
      .select(
        'delivery_flat_upto_2_km, delivery_per_km_above_2, rider_base_flat_upto_2_km, rider_base_per_km_above_2',
      )
      .eq('id', 'global')
      .single();
    expect(error, error?.message).toBeNull();
    expect({
      customerFlat: Number(row?.delivery_flat_upto_2_km),
      customerPerKm: Number(row?.delivery_per_km_above_2),
      riderFlat: Number(row?.rider_base_flat_upto_2_km),
      riderPerKm: Number(row?.rider_base_per_km_above_2),
    }).toEqual({
      customerFlat: CUSTOMER_INITIAL.flat,
      customerPerKm: CUSTOMER_INITIAL.perKm,
      riderFlat: RIDER_INITIAL.flat,
      riderPerKm: RIDER_INITIAL.perKm,
    });

    const riderInitial = await getRiderPayoutConfig();
    expect(riderInitial).toEqual({
      flatUpTo2Km: RIDER_INITIAL.flat,
      perKmAbove2: RIDER_INITIAL.perKm,
      returnPayEnabled: false,
      returnPayPerKm: 3,
      peakPayEnabled: false,
      peakPayStart: null,
      peakPayEnd: null,
      peakPayAmount: 0,
    });
    expect(await getDeliveryFeeConfig()).toEqual({
      flatUpTo2Km: CUSTOMER_INITIAL.flat,
      perKmAbove2: CUSTOMER_INITIAL.perKm,
    });
    expect(
      calculateDeliveryFee(3.3, {
        flatUpTo2Km: CUSTOMER_INITIAL.flat,
        perKmAbove2: CUSTOMER_INITIAL.perKm,
      }),
    ).toBe(63);
    expect(calculateTripPayout(3.3, riderInitial).basePay).toBe(46);
    expect(calculateTripPayout(3.3, riderInitial).total).toBe(46);

    await writeRates({
      delivery_flat_upto_2_km: CUSTOMER_CHANGED.flat,
      delivery_per_km_above_2: CUSTOMER_CHANGED.perKm,
    });
    expect(await getRiderPayoutConfig()).toEqual(riderInitial);
    expect(await getDeliveryFeeConfig()).toEqual({
      flatUpTo2Km: CUSTOMER_CHANGED.flat,
      perKmAbove2: CUSTOMER_CHANGED.perKm,
    });
    expect(
      calculateDeliveryFee(3.3, {
        flatUpTo2Km: CUSTOMER_CHANGED.flat,
        perKmAbove2: CUSTOMER_CHANGED.perKm,
      }),
    ).toBe(66);

    await writeRates({
      rider_base_flat_upto_2_km: RIDER_CHANGED.flat,
      rider_base_per_km_above_2: RIDER_CHANGED.perKm,
    });
    expect(await getDeliveryFeeConfig()).toEqual({
      flatUpTo2Km: CUSTOMER_CHANGED.flat,
      perKmAbove2: CUSTOMER_CHANGED.perKm,
    });
    const riderChanged = await getRiderPayoutConfig();
    expect(riderChanged.flatUpTo2Km).toBe(RIDER_CHANGED.flat);
    expect(riderChanged.perKmAbove2).toBe(RIDER_CHANGED.perKm);
    expect(calculateTripPayout(3.3, riderChanged).basePay).toBe(56);
  });

  it('enforces the rider base pay check constraint bounds and rejections', async () => {
    const invalidPairs = [
      { rider_base_flat_upto_2_km: 100, rider_base_per_km_above_2: 49 },
      { rider_base_flat_upto_2_km: 0, rider_base_per_km_above_2: 50 },
      { rider_base_flat_upto_2_km: 10001, rider_base_per_km_above_2: 50 },
      { rider_base_flat_upto_2_km: 100, rider_base_per_km_above_2: 0 },
      { rider_base_flat_upto_2_km: 100, rider_base_per_km_above_2: 1001 },
    ];

    for (const pair of invalidPairs) {
      const { error } = await supabaseAdmin
        .from('app_settings')
        .update(pair)
        .eq('id', 'global');
      expect(error, `expected DB rejection for ${JSON.stringify(pair)}`).toBeTruthy();
      expect(error?.message).toMatch(/chk_app_settings_rider_base_payout|check constraint/i);
    }

    await writeRates({
      rider_base_flat_upto_2_km: 100,
      rider_base_per_km_above_2: 50,
    });
    const persisted = await getRiderPayoutConfig();
    expect(persisted.flatUpTo2Km).toBe(100);
    expect(persisted.perKmAbove2).toBe(50);
  });

  it('leaves seeded order payout breakdown and settlement snapshots unchanged by pricing changes', async () => {
    const phone = uniquePhone('93');
    phones.push(phone);
    const rider = await createRider({
      name: `${TAG}-RIDER`,
      phone: uniquePhone('94'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    const orderId = await seedOrder({
      customerName: `${TAG}-ORDER`,
      phone,
      orderStatus: 'delivered',
      paymentMethod: 'online',
      paymentStatus: 'paid',
      totalAmount: 220,
      deliveryFee: ORDER_FIXTURE.deliveryFee,
      riderId: rider.id,
      riderEarning: ORDER_FIXTURE.riderEarning,
      riderBasePay: ORDER_FIXTURE.riderBasePay,
      riderReturnPay: ORDER_FIXTURE.riderReturnPay,
      riderPeakPay: ORDER_FIXTURE.riderPeakPay,
    });
    createdOrderIds.push(orderId);

    const { data: settlement, error: settlementError } = await supabaseAdmin
      .from('rider_settlements')
      .insert({
        rider_id: rider.id,
        week_start: '2026-12-14',
        week_end: '2026-12-20',
        total_deliveries: SETTLEMENT_FIXTURE.totalDeliveries,
        total_earnings: SETTLEMENT_FIXTURE.totalEarnings,
        total_bonus: SETTLEMENT_FIXTURE.totalBonus,
        total_amount: SETTLEMENT_FIXTURE.totalAmount,
        delivered_base_pay: SETTLEMENT_FIXTURE.deliveredBasePay,
        delivered_return_pay: SETTLEMENT_FIXTURE.deliveredReturnPay,
        delivered_peak_pay: SETTLEMENT_FIXTURE.deliveredPeakPay,
      })
      .select('id')
      .single();
    expect(settlementError, settlementError?.message).toBeNull();
    const settlementId = settlement?.id as string;
    createdSettlementIds.push(settlementId);

    await writePricing({
      customerFlat: CUSTOMER_CHANGED.flat,
      customerPerKm: CUSTOMER_CHANGED.perKm,
      riderFlat: RIDER_CHANGED.flat,
      riderPerKm: RIDER_CHANGED.perKm,
    });
    expect((await getRiderPayoutConfig()).flatUpTo2Km).toBe(RIDER_CHANGED.flat);
    expect((await getDeliveryFeeConfig()).flatUpTo2Km).toBe(CUSTOMER_CHANGED.flat);

    const storedOrder = await getOrder(orderId);
    expect({
      delivery_fee: Number(storedOrder.delivery_fee),
      rider_earning: Number(storedOrder.rider_earning),
      rider_base_pay: Number(storedOrder.rider_base_pay),
      rider_return_pay: Number(storedOrder.rider_return_pay),
      rider_peak_pay: Number(storedOrder.rider_peak_pay),
    }).toEqual({
      delivery_fee: ORDER_FIXTURE.deliveryFee,
      rider_earning: ORDER_FIXTURE.riderEarning,
      rider_base_pay: ORDER_FIXTURE.riderBasePay,
      rider_return_pay: ORDER_FIXTURE.riderReturnPay,
      rider_peak_pay: ORDER_FIXTURE.riderPeakPay,
    });

    const { data: storedSettlement, error: storedSettlementError } = await supabaseAdmin
      .from('rider_settlements')
      .select(
        'total_deliveries, total_earnings, total_bonus, total_amount, delivered_base_pay, delivered_return_pay, delivered_peak_pay',
      )
      .eq('id', settlementId)
      .single();
    expect(storedSettlementError, storedSettlementError?.message).toBeNull();
    expect({
      total_deliveries: Number(storedSettlement?.total_deliveries),
      total_earnings: Number(storedSettlement?.total_earnings),
      total_bonus: Number(storedSettlement?.total_bonus),
      total_amount: Number(storedSettlement?.total_amount),
      delivered_base_pay: Number(storedSettlement?.delivered_base_pay),
      delivered_return_pay: Number(storedSettlement?.delivered_return_pay),
      delivered_peak_pay: Number(storedSettlement?.delivered_peak_pay),
    }).toEqual({
      total_deliveries: SETTLEMENT_FIXTURE.totalDeliveries,
      total_earnings: SETTLEMENT_FIXTURE.totalEarnings,
      total_bonus: SETTLEMENT_FIXTURE.totalBonus,
      total_amount: SETTLEMENT_FIXTURE.totalAmount,
      delivered_base_pay: SETTLEMENT_FIXTURE.deliveredBasePay,
      delivered_return_pay: SETTLEMENT_FIXTURE.deliveredReturnPay,
      delivered_peak_pay: SETTLEMENT_FIXTURE.deliveredPeakPay,
    });
  });
});

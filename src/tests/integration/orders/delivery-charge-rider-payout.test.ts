import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/license', () => ({
  getLicenseState: vi.fn(async () => 'active'),
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: vi.fn(async () => ({
    distanceKm: 3.3,
    durationSeconds: 900,
    polyline: null,
  })),
  getGoogleMapsTripRouteData: vi.fn(async () => null),
  getGoogleMapsRouteDataForAddress: vi.fn(async () => ({
    distanceKm: 3.3,
    durationSeconds: 900,
    polyline: null,
  })),
}));

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
}));

import { createOrder, quoteOrder, type OrderInput } from '@/app/actions/orderActions';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { acquireStorefrontBaseline } from '../support/baseline';
import { integrationRequest } from '../support/requestContext';
import {
  createMenuItem,
  deleteCustomerByPhones,
  deleteMenuItem,
  deleteOrder,
  deleteOrdersByPhones,
  getOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';

const TAG = `IT-SPLITPAY-${uniqueSuffix()}`;
const ITEM_PRICE = 150;
const QUANTITY = 2;
const SUBTOTAL = ITEM_PRICE * QUANTITY;
const DISTANCE_KM = 3.3;
const DELIVERY_LAT = 24.81;
const DELIVERY_LNG = 85.01;
// 19:00 IST = 13:30Z — start of the seeded 19:00–21:00 peak window.
const PEAK_INSTANT = new Date('2026-12-22T13:30:00.000Z');

let restoreBaseline: () => Promise<void>;
let menuItemId = '';
let ipCounter = 0;
const createdOrderIds: string[] = [];
const createdOfferIds: string[] = [];
const phones: string[] = [];

function nextIp(): string {
  ipCounter += 1;
  return `10.12.${(ipCounter % 250) + 1}.${(ipCounter * 7) % 250 + 1}`;
}

function inputFor(phone: string): OrderInput {
  return {
    customer_name: `${TAG} Customer`,
    customer_phone: phone,
    delivery_address: '42 Split Pricing Avenue, Test City',
    items: [{ id: menuItemId, name: 'Split Dish', price: ITEM_PRICE, quantity: QUANTITY }],
    total_amount: 1,
    payment_method: 'cod',
    lat: DELIVERY_LAT,
    lng: DELIVERY_LNG,
  };
}

interface PricingSeed {
  customerFlat: number;
  customerPerKm: number;
  riderFlat: number;
  riderPerKm: number;
  returnPayEnabled?: boolean;
  returnPayPerKm?: number;
  peakPayEnabled?: boolean;
  peakPayStart?: string | null;
  peakPayEnd?: string | null;
  peakPayAmount?: number;
}

async function seedPricing(seed: PricingSeed): Promise<void> {
  const { error } = await supabaseAdmin
    .from('app_settings')
    .update({
      delivery_flat_upto_2_km: seed.customerFlat,
      delivery_per_km_above_2: seed.customerPerKm,
      rider_base_flat_upto_2_km: seed.riderFlat,
      rider_base_per_km_above_2: seed.riderPerKm,
      return_pay_enabled: seed.returnPayEnabled ?? false,
      return_pay_per_km: seed.returnPayPerKm ?? 3,
      peak_pay_enabled: seed.peakPayEnabled ?? false,
      peak_pay_start: seed.peakPayStart ?? null,
      peak_pay_end: seed.peakPayEnd ?? null,
      peak_pay_amount: seed.peakPayAmount ?? 0,
    })
    .eq('id', 'global');
  if (error) throw new Error(`[integration] seed pricing: ${error.message}`);
}

async function resetPricing(): Promise<void> {
  await seedPricing({ customerFlat: 20, customerPerKm: 12, riderFlat: 20, riderPerKm: 12 });
}

async function createFreeDeliveryOffer(threshold: number): Promise<string> {
  const { data, error } = await supabaseAdmin
    .from('offers')
    .insert({
      type: 'free_delivery',
      label: `${TAG}-FREE`,
      config: { threshold },
      active: true,
    })
    .select('id')
    .single();
  if (error || !data) {
    throw new Error(`[integration] create free-delivery offer: ${error?.message ?? 'no row'}`);
  }
  const id = data.id as string;
  createdOfferIds.push(id);
  return id;
}

async function deleteOffers(): Promise<void> {
  if (createdOfferIds.length === 0) return;
  await supabaseAdmin.from('offers').delete().in('id', createdOfferIds);
  createdOfferIds.length = 0;
}

async function updateCustomerChargeOnly(flat: number, perKm: number): Promise<void> {
  const { error } = await supabaseAdmin
    .from('app_settings')
    .update({ delivery_flat_upto_2_km: flat, delivery_per_km_above_2: perKm })
    .eq('id', 'global');
  if (error) throw new Error(`[integration] update customer charge: ${error.message}`);
}

describe('Ticket #187 customer delivery charge vs rider payout at order placement', () => {
  beforeAll(async () => {
    process.env.NEXT_PUBLIC_ENABLE_COD = 'true';
    restoreBaseline = await acquireStorefrontBaseline();
    const item = await createMenuItem({ name: `${TAG}-DISH`, price: ITEM_PRICE });
    menuItemId = item.id;
  }, 60_000);

  afterEach(async () => {
    vi.useRealTimers();
    integrationRequest.reset();
    clearTripRouteCaches();
    await deleteOffers();
    await resetPricing();
    for (const id of createdOrderIds.splice(0)) {
      await deleteOrder(id);
    }
    for (const phone of phones.splice(0)) {
      await deleteCustomerByPhones([phone]);
    }
  });

  afterAll(async () => {
    await deleteOffers();
    await deleteOrdersByPhones(phones);
    if (menuItemId) await deleteMenuItem(menuItemId);
    await restoreBaseline?.();
  }, 60_000);

  it('free-delivery offer zeroes only customer delivery_fee while rider payout freezes from rider config', async () => {
    await seedPricing({
      customerFlat: 20,
      customerPerKm: 12,
      riderFlat: 30,
      riderPerKm: 20,
      returnPayEnabled: true,
      returnPayPerKm: 5,
      peakPayEnabled: true,
      peakPayStart: '19:00',
      peakPayEnd: '21:00',
      peakPayAmount: 15,
    });
    const offerId = await createFreeDeliveryOffer(100);
    vi.useFakeTimers({ toFake: ['Date'], now: PEAK_INSTANT });

    const phone = uniquePhone('91');
    phones.push(phone);

    integrationRequest.setIp(nextIp());
    const quote = await quoteOrder(inputFor(phone));
    expect(quote.success, quote.success ? '' : quote.error).toBe(true);
    if (quote.success) {
      expect(quote.data.delivery_fee).toBe(0);
      expect(quote.data.total_amount).toBe(SUBTOTAL);
      expect(quote.data.distance_km).toBe(DISTANCE_KM);
    }

    integrationRequest.setIp(nextIp());
    const created = await createOrder(inputFor(phone));
    expect(created.success, created.success ? '' : created.error).toBe(true);
    if (!created.success) return;
    createdOrderIds.push(created.data.id);
    expect(created.data.total_amount).toBe(SUBTOTAL);

    const stored = await getOrder(created.data.id);
    expect(Number(stored.delivery_fee)).toBe(0);
    expect(Number(stored.total_amount)).toBe(SUBTOTAL);
    expect(Number(stored.discount_amount)).toBe(0);
    // Rider payout from rider base 30/20 + return 5/km + peak 15:
    // base round(3.3 * 20) = 66, return round(3.3 * 5) = 17, peak 15.
    expect(Number(stored.rider_base_pay)).toBe(66);
    expect(Number(stored.rider_return_pay)).toBe(17);
    expect(Number(stored.rider_peak_pay)).toBe(15);
    expect(Number(stored.rider_earning)).toBe(98);
    expect((stored as unknown as { applied_offers?: unknown }).applied_offers).toEqual([
      { id: offerId, type: 'free_delivery', config: { threshold: 100 } },
    ]);
  });

  it('changing only the customer delivery charge changes new orders but leaves rider payout and breakdown unchanged', async () => {
    const riderFields = {
      riderFlat: 30,
      riderPerKm: 20,
      returnPayEnabled: true,
      returnPayPerKm: 5,
      peakPayEnabled: true,
      peakPayStart: '19:00',
      peakPayEnd: '21:00',
      peakPayAmount: 15,
    };
    await seedPricing({ customerFlat: 20, customerPerKm: 12, ...riderFields });
    vi.useFakeTimers({ toFake: ['Date'], now: PEAK_INSTANT });

    const phoneA = uniquePhone('92');
    phones.push(phoneA);
    integrationRequest.setIp(nextIp());
    const first = await createOrder(inputFor(phoneA));
    expect(first.success, first.success ? '' : first.error).toBe(true);
    if (!first.success) return;
    createdOrderIds.push(first.data.id);
    // Customer round(3.3 * 12) = 40 (not rider base round(3.3 * 20) = 66); total 340.
    expect(first.data.total_amount).toBe(340);
    const firstRow = await getOrder(first.data.id);
    expect(Number(firstRow.delivery_fee)).toBe(40);
    expect(Number(firstRow.total_amount)).toBe(340);
    expect(Number(firstRow.rider_base_pay)).toBe(66);
    expect(Number(firstRow.rider_return_pay)).toBe(17);
    expect(Number(firstRow.rider_peak_pay)).toBe(15);
    expect(Number(firstRow.rider_earning)).toBe(98);

    await updateCustomerChargeOnly(10, 8);

    const phoneB = uniquePhone('93');
    phones.push(phoneB);
    integrationRequest.setIp(nextIp());
    const second = await createOrder(inputFor(phoneB));
    expect(second.success, second.success ? '' : second.error).toBe(true);
    if (!second.success) return;
    createdOrderIds.push(second.data.id);
    // Customer round(3.3 * 8) = 26; total 326; rider payout identical to the first order.
    expect(second.data.total_amount).toBe(326);
    const secondRow = await getOrder(second.data.id);
    expect(Number(secondRow.delivery_fee)).toBe(26);
    expect(Number(secondRow.total_amount)).toBe(326);
    expect(Number(secondRow.rider_base_pay)).toBe(66);
    expect(Number(secondRow.rider_return_pay)).toBe(17);
    expect(Number(secondRow.rider_peak_pay)).toBe(15);
    expect(Number(secondRow.rider_earning)).toBe(98);

    // Existing order keeps its frozen fee and payout after the settings change.
    const firstRowAfter = await getOrder(first.data.id);
    expect(Number(firstRowAfter.delivery_fee)).toBe(40);
    expect(Number(firstRowAfter.total_amount)).toBe(340);
    expect(Number(firstRowAfter.rider_base_pay)).toBe(66);
    expect(Number(firstRowAfter.rider_return_pay)).toBe(17);
    expect(Number(firstRowAfter.rider_peak_pay)).toBe(15);
    expect(Number(firstRowAfter.rider_earning)).toBe(98);
  });

  it('quoteOrder prices the customer delivery charge only when rider base payout is higher', async () => {
    await seedPricing({
      customerFlat: 20,
      customerPerKm: 12,
      riderFlat: 50,
      riderPerKm: 25,
    });

    integrationRequest.setIp(nextIp());
    const quote = await quoteOrder(inputFor(uniquePhone('94')));
    expect(quote.success, quote.success ? '' : quote.error).toBe(true);
    if (quote.success) {
      // Customer round(3.3 * 12) = 40; rider base would be round(3.3 * 25) = 83.
      expect(quote.data.delivery_fee).toBe(40);
      expect(quote.data.total_amount).toBe(340);
      expect(quote.data.distance_km).toBe(DISTANCE_KM);
      expect(quote.data.discount_amount).toBe(0);
    }
  });
});

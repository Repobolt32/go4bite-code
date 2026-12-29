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
  getGoogleMapsTripRouteData: vi.fn(async () => ({
    distanceKm: 2.8,
    durationSeconds: 540,
    polyline: null,
  })),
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

import { createOrder, cancelOrder, type OrderInput } from '@/app/actions/orderActions';
import { updateOrderStatus } from '@/app/actions/adminActions';
import { updateAppSettings } from '@/app/actions/settingsActions';
import {
  markOrderAsDeliveredRider,
  verifyRiderPickupCode,
} from '@/app/actions/riderActions.server';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { buildDeliveryCode } from '@/lib/deliveryCode';
import { encryptPickupOtp, hashPickupOtp } from '@/lib/pickupOtp';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { getRestoCoordinates } from '@/lib/validation';
import { mintAdminToken, mintRiderToken, signCustomerSession } from '../support/auth';
import { acquireStorefrontBaseline } from '../support/baseline';
import { integrationRequest } from '../support/requestContext';
import {
  createMenuItem,
  createRider,
  deleteCustomerByPhones,
  deleteMenuItem,
  deleteOrder,
  deleteOrdersByPhones,
  deleteRider,
  getOrder,
  resolveRestaurantId,
  seedBatch,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';

const TAG = `IT-PEAKPAY-${uniqueSuffix()}`;
const ITEM_PRICE = 150;
const DELIVERY_LAT = 24.81;
const DELIVERY_LNG = 85.01;
const PICKUP_CODE = '4821';

let restoreBaseline: () => Promise<void>;
let menuItemId = '';
let ipCounter = 0;
const createdOrderIds: string[] = [];
const createdBatchIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

function nextIp(): string {
  ipCounter += 1;
  return `10.11.${(ipCounter % 250) + 1}.${(ipCounter * 7) % 250 + 1}`;
}

function inputFor(phone: string, itemId: string): OrderInput {
  return {
    customer_name: `${TAG} Customer`,
    customer_phone: phone,
    delivery_address: '42 Peak Pay Avenue, Test City',
    items: [{ id: itemId, name: 'Peak Dish', price: ITEM_PRICE, quantity: 2 }],
    total_amount: 340,
    payment_method: 'cod',
    lat: DELIVERY_LAT,
    lng: DELIVERY_LNG,
  };
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function seedPickupCode(orderId: string): Promise<void> {
  const restaurantId = await resolveRestaurantId();
  const { error } = await supabaseAdmin.from('order_pickup_codes').insert({
    order_id: orderId,
    restaurant_id: restaurantId,
    code_hash: hashPickupOtp(PICKUP_CODE, orderId),
    code_enc: encryptPickupOtp(PICKUP_CODE),
  });
  if (error) throw new Error(`[integration] seed pickup code: ${error.message}`);
}

async function attachDeliveryCode(orderId: string): Promise<string> {
  const bundle = buildDeliveryCode(orderId);
  const { error } = await supabaseAdmin
    .from('orders')
    .update({
      delivery_code_required: true,
      delivery_code_hash: bundle.hash,
      delivery_code_encrypted: bundle.encrypted,
      route_polyline: 'integration-test-polyline',
    })
    .eq('id', orderId);
  if (error) throw new Error(`[integration] attach delivery code: ${error.message}`);
  return bundle.code;
}

async function riderTotals(riderId: string) {
  const { data, error } = await supabaseAdmin
    .from('riders')
    .select('total_deliveries, total_earnings')
    .eq('id', riderId)
    .single();
  if (error || !data) throw new Error(`[integration] rider totals: ${error?.message ?? 'no row'}`);
  return {
    deliveries: Number(data.total_deliveries ?? 0),
    earnings: Number(data.total_earnings ?? 0),
  };
}

describe('Ticket #180 peak pay lifecycle against real DB', () => {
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
    clearBatchMatrixCaches();

    await supabaseAdmin
      .from('app_settings')
      .update({
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 12,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 12,
        return_pay_enabled: false,
        return_pay_per_km: 3,
        peak_pay_enabled: false,
        peak_pay_start: null,
        peak_pay_end: null,
        peak_pay_amount: 0,
      })
      .eq('id', 'global');

    if (createdOrderIds.length > 0) {
      await supabaseAdmin
        .from('orders')
        .update({ batch_id: null, batch_index: null })
        .in('id', createdOrderIds);
    }
    if (createdBatchIds.length > 0) {
      await supabaseAdmin.from('batches').delete().in('id', createdBatchIds);
      createdBatchIds.length = 0;
    }
    for (const id of createdOrderIds.splice(0)) {
      await deleteOrder(id);
    }
    for (const phone of phones.splice(0)) {
      await deleteCustomerByPhones([phone]);
    }
    for (const riderId of createdRiderIds.splice(0)) {
      await deleteRider(riderId);
    }
  });

  afterAll(async () => {
    await deleteOrdersByPhones(phones);
    if (menuItemId) await deleteMenuItem(menuItemId);
    await restoreBaseline?.();
  }, 60_000);

  it('enforces app_settings peak pay DB check constraints and saves valid settings via updateAppSettings', async () => {
    await signInAdmin();

    const badWindow = await updateAppSettings({
      peak_pay_enabled: true,
      peak_pay_start: '21:00',
      peak_pay_end: '19:00',
      peak_pay_amount: 15,
    });
    expect(badWindow.success).toBe(false);

    const badAmount = await updateAppSettings({
      peak_pay_enabled: true,
      peak_pay_start: '19:00',
      peak_pay_end: '21:00',
      peak_pay_amount: 0,
    });
    expect(badAmount.success).toBe(false);

    const valid = await updateAppSettings({
      peak_pay_enabled: true,
      peak_pay_start: '19:00',
      peak_pay_end: '21:00',
      peak_pay_amount: 15,
    });
    expect(valid.success, valid.error).toBe(true);

    // Direct DB constraint guards
    const { error: checkOrderErr } = await supabaseAdmin
      .from('app_settings')
      .update({ peak_pay_start: '22:00', peak_pay_end: '20:00' })
      .eq('id', 'global');
    expect(checkOrderErr).toBeTruthy();

    const { error: checkAmountErr } = await supabaseAdmin
      .from('app_settings')
      .update({ peak_pay_enabled: true, peak_pay_amount: 0 })
      .eq('id', 'global');
    expect(checkAmountErr).toBeTruthy();

    const { error: checkCeilingErr } = await supabaseAdmin
      .from('app_settings')
      .update({ peak_pay_amount: 1001 })
      .eq('id', 'global');
    expect(checkCeilingErr).toBeTruthy();
  });

  it('freezes peak pay at placement inside IST window (start inclusive, end exclusive), keeps customer delivery_fee untouched, and credits total on delivery', async () => {
    await signInAdmin();
    const saveRes = await updateAppSettings({
      return_pay_enabled: true,
      return_pay_per_km: 3,
      peak_pay_enabled: true,
      peak_pay_start: '19:00',
      peak_pay_end: '21:00',
      peak_pay_amount: 15,
    });
    expect(saveRes.success, saveRes.error).toBe(true);

    // Exact IST start: 19:00:00 IST = 13:30:00Z -> peak pay ₹15 applies
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-22T13:30:00.000Z') });

    const inPhone = uniquePhone('91');
    phones.push(inPhone);
    integrationRequest.setIp(nextIp());

    const inOrder = await createOrder(inputFor(inPhone, menuItemId));
    expect(inOrder.success, inOrder.success ? '' : inOrder.error).toBe(true);
    if (!inOrder.success) return;
    createdOrderIds.push(inOrder.data.id);

    // Customer pays base delivery fee only (₹40), not ₹65
    expect(inOrder.data.total_amount).toBe(ITEM_PRICE * 2 + 40);

    const storedIn = await getOrder(inOrder.data.id);
    expect(Number(storedIn.delivery_fee)).toBe(40);
    expect(Number(storedIn.rider_base_pay)).toBe(40);
    expect(Number(storedIn.rider_return_pay)).toBe(10);
    expect(Number(storedIn.rider_peak_pay)).toBe(15);
    expect(Number(storedIn.rider_earning)).toBe(65);

    // Exact IST end: 21:00:00 IST = 15:30:00Z -> end exclusive, peak pay = 0
    vi.setSystemTime(new Date('2026-12-22T15:30:00.000Z'));
    const outPhone = uniquePhone('92');
    phones.push(outPhone);
    integrationRequest.setIp(nextIp());

    const outOrder = await createOrder(inputFor(outPhone, menuItemId));
    expect(outOrder.success, outOrder.success ? '' : outOrder.error).toBe(true);
    if (!outOrder.success) return;
    createdOrderIds.push(outOrder.data.id);

    const storedOut = await getOrder(outOrder.data.id);
    expect(Number(storedOut.rider_base_pay)).toBe(40);
    expect(Number(storedOut.rider_return_pay)).toBe(10);
    expect(Number(storedOut.rider_peak_pay)).toBe(0);
    expect(Number(storedOut.rider_earning)).toBe(50);

    vi.useRealTimers();

    // Turn peak pay off AFTER placement — frozen ₹65 order still credits ₹65 on delivery
    const disableRes = await updateAppSettings({
      peak_pay_enabled: false,
      peak_pay_start: null,
      peak_pay_end: null,
      peak_pay_amount: 0,
    });
    expect(disableRes.success, disableRes.error).toBe(true);

    const rider = await createRider({
      name: `${TAG}-RIDER`,
      phone: uniquePhone('81'),
      isOnline: true,
      currentLocation: { lat: DELIVERY_LAT, lng: DELIVERY_LNG },
    });
    createdRiderIds.push(rider.id);
    const riderToken = await mintRiderToken(rider);

    await supabaseAdmin
      .from('orders')
      .update({ order_status: 'ready', rider_id: rider.id })
      .eq('id', inOrder.data.id);
    await seedPickupCode(inOrder.data.id);
    const deliveryCode = await attachDeliveryCode(inOrder.data.id);

    const pickup = await verifyRiderPickupCode(riderToken, inOrder.data.id, rider.id, PICKUP_CODE);
    expect(pickup.success, pickup.success ? '' : pickup.error).toBe(true);

    const before = await riderTotals(rider.id);
    const delivered = await markOrderAsDeliveredRider(riderToken, inOrder.data.id, rider.id, deliveryCode);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);

    const after = await riderTotals(rider.id);
    expect(after.deliveries).toBe(before.deliveries + 1);
    expect(after.earnings).toBe(before.earnings + 65);
  });

  it('stage-3 post-pickup cancellation via cancelOrder and admin updateOrderStatus strips both return pay and peak pay', async () => {
    const rider = await createRider({
      name: `${TAG}-CAN-RIDER`,
      phone: uniquePhone('82'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    const custPhone = uniquePhone('73');
    phones.push(custPhone);
    const custOrderId = await seedOrder({
      customerName: `${TAG}-CUST-CAN`,
      phone: custPhone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: rider.id,
      riderEarning: 65,
      riderBasePay: 40,
      riderReturnPay: 10,
      riderPeakPay: 15,
      distanceKm: 3.3,
      durationSeconds: 900,
      lat: DELIVERY_LAT,
      lng: DELIVERY_LNG,
      createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    createdOrderIds.push(custOrderId);

    integrationRequest.setCookie('customer_session', await signCustomerSession(custPhone, [custOrderId], true));
    const custCancel = await cancelOrder(custOrderId, 'Customer unreachable');
    expect(custCancel.success, custCancel.success ? '' : custCancel.error).toBe(true);

    const custAfter = await getOrder(custOrderId);
    expect(custAfter.cancellation_stage).toBe(3);
    expect(Number(custAfter.rider_base_pay)).toBe(40);
    expect(Number(custAfter.rider_return_pay)).toBe(0);
    expect(Number(custAfter.rider_peak_pay)).toBe(0);
    expect(Number(custAfter.rider_earning)).toBe(40);

    const { data: custReturnRow } = await supabaseAdmin
      .from('order_returns')
      .select('return_leg_earning')
      .eq('order_id', custOrderId)
      .single();
    expect(Number(custReturnRow?.return_leg_earning)).toBe(40);

    const adminPhone = uniquePhone('74');
    phones.push(adminPhone);
    const adminOrderId = await seedOrder({
      customerName: `${TAG}-ADM-CAN`,
      phone: adminPhone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: rider.id,
      riderEarning: 65,
      riderBasePay: 40,
      riderReturnPay: 10,
      riderPeakPay: 15,
      distanceKm: 3.3,
      durationSeconds: 900,
      lat: DELIVERY_LAT,
      lng: DELIVERY_LNG,
      createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    createdOrderIds.push(adminOrderId);

    await signInAdmin();
    const adminCancel = await updateOrderStatus(adminOrderId, 'cancelled', 'Admin stage-3 cancel');
    expect(adminCancel.success, adminCancel.error).toBe(true);

    const adminAfter = await getOrder(adminOrderId);
    expect(adminAfter.cancellation_stage).toBe(3);
    expect(Number(adminAfter.rider_base_pay)).toBe(40);
    expect(Number(adminAfter.rider_return_pay)).toBe(0);
    expect(Number(adminAfter.rider_peak_pay)).toBe(0);
    expect(Number(adminAfter.rider_earning)).toBe(40);

    const { data: adminReturnRow } = await supabaseAdmin
      .from('order_returns')
      .select('return_leg_earning')
      .eq('order_id', adminOrderId)
      .single();
    expect(Number(adminReturnRow?.return_leg_earning)).toBe(40);
  });

  it('direct-seeded batch and cancellation cleanup preserve per-order frozen peak pay', async () => {
    await signInAdmin();
    // Enable return pay, leave peak pay OFF so we prove batching preserves frozen rider_peak_pay
    const saveRes = await updateAppSettings({
      return_pay_enabled: true,
      return_pay_per_km: 3,
      peak_pay_enabled: false,
      peak_pay_start: null,
      peak_pay_end: null,
      peak_pay_amount: 0,
    });
    expect(saveRes.success, saveRes.error).toBe(true);

    const resto = getRestoCoordinates();
    const rider = await createRider({
      name: `${TAG}-BATCH-RIDER`,
      phone: uniquePhone('83'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    // Order A (1.5 km, frozen peak ₹15): solo base 20 + return 5 + peak 15 = 40
    // Order B (3.3 km, frozen peak ₹20): solo base 40 + return 10 + peak 20 = 70
    const phoneA = uniquePhone('75');
    const phoneB = uniquePhone('76');
    phones.push(phoneA, phoneB);

    const orderAId = await seedOrder({
      customerName: `${TAG}-B-A`,
      phone: phoneA,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 220,
      deliveryFee: 20,
      riderId: rider.id,
      riderEarning: 40,
      riderBasePay: 20,
      riderReturnPay: 5,
      riderPeakPay: 15,
      distanceKm: 1.5,
      durationSeconds: 300,
      lat: resto.lat + 0.005,
      lng: resto.lng + 0.005,
    });
    const orderBId = await seedOrder({
      customerName: `${TAG}-B-B`,
      phone: phoneB,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: null,
      riderEarning: 70,
      riderBasePay: 40,
      riderReturnPay: 10,
      riderPeakPay: 20,
      distanceKm: 3.3,
      durationSeconds: 600,
      lat: resto.lat + 0.025,
      lng: resto.lng + 0.025,
    });
    createdOrderIds.push(orderAId, orderBId);

    const batchId = await seedBatch({
      orderAId,
      orderBId,
      riderId: rider.id,
      riderPhone: rider.phone,
      earningA: 35,
      earningB: 70,
      basePayA: 20,
      returnPayA: 0,
      basePayB: 40,
      returnPayB: 10,
    });
    createdBatchIds.push(batchId);

    const stop1 = await getOrder(orderAId);
    const stop2 = await getOrder(orderBId);
    // Stop 1: base 20 + return 0 + frozen peak 15 = 35
    expect(Number(stop1.rider_base_pay)).toBe(20);
    expect(Number(stop1.rider_return_pay)).toBe(0);
    expect(Number(stop1.rider_peak_pay)).toBe(15);
    expect(Number(stop1.rider_earning)).toBe(35);
    // Stop 2: base 40 + return 10 + frozen peak 20 = 70
    expect(Number(stop2.rider_base_pay)).toBe(40);
    expect(Number(stop2.rider_return_pay)).toBe(10);
    expect(Number(stop2.rider_peak_pay)).toBe(20);
    expect(Number(stop2.rider_earning)).toBe(70);

    // Dissolve by cancelling stop 2 -> survivor (stop 1) regains solo return 5 and keeps frozen peak 15 => 40
    const dissolveRes = await updateOrderStatus(orderBId, 'cancelled', 'Stop 2 cancelled pre-dispatch');
    expect(dissolveRes.success, dissolveRes.error).toBe(true);

    const survivorA = await getOrder(orderAId);
    expect(Number(survivorA.rider_base_pay)).toBe(20);
    expect(Number(survivorA.rider_return_pay)).toBe(5);
    expect(Number(survivorA.rider_peak_pay)).toBe(15);
    expect(Number(survivorA.rider_earning)).toBe(40);

    // Test a held-pair batch too with a third held order C (2.2 km, frozen peak 0)
    const phoneC = uniquePhone('77');
    phones.push(phoneC);
    const orderCId = await seedOrder({
      customerName: `${TAG}-B-C`,
      phone: phoneC,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 226,
      deliveryFee: 26,
      riderId: rider.id,
      riderEarning: 33,
      riderBasePay: 26,
      riderReturnPay: 7,
      riderPeakPay: 0,
      distanceKm: 2.2,
      durationSeconds: 420,
      lat: resto.lat + 0.015,
      lng: resto.lng + 0.015,
    });
    createdOrderIds.push(orderCId);

    const heldBatchId = await seedBatch({
      orderAId,
      orderBId: orderCId,
      riderId: rider.id,
      riderPhone: rider.phone,
      earningA: 35,
      earningB: 33,
      basePayA: 20,
      returnPayA: 0,
      basePayB: 26,
      returnPayB: 7,
      heldPair: true,
    });
    createdBatchIds.push(heldBatchId);

    const heldStop1 = await getOrder(orderAId);
    const heldStop2 = await getOrder(orderCId);
    expect(Number(heldStop1.rider_peak_pay)).toBe(15);
    expect(Number(heldStop1.rider_earning)).toBe(35);
    expect(Number(heldStop2.rider_peak_pay)).toBe(0);
    expect(Number(heldStop2.rider_earning)).toBe(33);
  });
});

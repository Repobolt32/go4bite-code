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

import { createOrder, cancelOrder, type OrderInput } from '@/app/actions/orderActions';
import { updateOrderStatus } from '@/app/actions/adminActions';
import { updateAppSettings } from '@/app/actions/settingsActions';
import { ownerConfirmDelivery } from '@/app/actions/ownerActions';
import {
  markOrderAsDeliveredRider,
  verifyRiderPickupCode,
} from '@/app/actions/riderActions.server';
import { buildDeliveryCode } from '@/lib/deliveryCode';
import { encryptPickupOtp, hashPickupOtp } from '@/lib/pickupOtp';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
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
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';

const TAG = `IT-RETPAY-${uniqueSuffix()}`;
const ITEM_PRICE = 150;
const DELIVERY_LAT = 24.81;
const DELIVERY_LNG = 85.01;
const PICKUP_CODE = '4821';

let restoreBaseline: () => Promise<void>;
let menuItemId = '';
let ipCounter = 0;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

function nextIp(): string {
  ipCounter += 1;
  return `10.9.${(ipCounter % 250) + 1}.${(ipCounter * 7) % 250 + 1}`;
}

function inputFor(phone: string, itemId: string): OrderInput {
  return {
    customer_name: `${TAG} Customer`,
    customer_phone: phone,
    delivery_address: '42 Return Pay Avenue, Test City',
    items: [{ id: itemId, name: 'Test Dish', price: ITEM_PRICE, quantity: 2 }],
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

describe('Ticket #178 return pay solo lifecycle against real DB', () => {
  beforeAll(async () => {
    process.env.NEXT_PUBLIC_ENABLE_COD = 'true';
    restoreBaseline = await acquireStorefrontBaseline();
    const item = await createMenuItem({ name: `${TAG}-DISH`, price: ITEM_PRICE });
    menuItemId = item.id;
  }, 60_000);

  afterEach(async () => {
    integrationRequest.reset();
    clearTripRouteCaches();
    await supabaseAdmin
      .from('app_settings')
      .update({
        delivery_flat_upto_2_km: 20,
        delivery_per_km_above_2: 12,
        rider_base_flat_upto_2_km: 20,
        rider_base_per_km_above_2: 12,
        return_pay_enabled: false,
        return_pay_per_km: 3,
      })
      .eq('id', 'global');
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

  it('enforces app_settings return_pay_per_km constraint (1..1000) and saves valid settings via updateAppSettings', async () => {
    await signInAdmin();
    const invalid = await updateAppSettings({ return_pay_enabled: true, return_pay_per_km: 0 });
    expect(invalid.success).toBe(false);

    const valid = await updateAppSettings({ return_pay_enabled: true, return_pay_per_km: 4 });
    expect(valid.success, valid.error).toBe(true);

    // Direct DB check constraint guard
    const { error: checkErr } = await supabaseAdmin
      .from('app_settings')
      .update({ return_pay_per_km: 1001 })
      .eq('id', 'global');
    expect(checkErr).toBeTruthy();
  });

  it('freezes solo order base pay, return pay, and trip total at placement without altering customer delivery_fee, and credits stored trip payout on delivery', async () => {
    await signInAdmin();
    const saveRes = await updateAppSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    expect(saveRes.success, saveRes.error).toBe(true);

    const phone = uniquePhone('91');
    phones.push(phone);
    integrationRequest.setIp(nextIp());

    // 3.3 km -> basePay = round(3.3 * 12) = 40, returnPay = round(3.3 * 3) = 10, total = 50
    const created = await createOrder(inputFor(phone, menuItemId));
    expect(created.success, created.success ? '' : created.error).toBe(true);
    if (!created.success) return;
    const orderId = created.data.id;
    createdOrderIds.push(orderId);

    // Customer bill uses base delivery fee only (40), not 50
    expect(created.data.total_amount).toBe(ITEM_PRICE * 2 + 40);

    const stored = await getOrder(orderId);
    expect(Number(stored.delivery_fee)).toBe(40);
    expect(Number(stored.rider_base_pay)).toBe(40);
    expect(Number(stored.rider_return_pay)).toBe(10);
    expect(Number(stored.rider_earning)).toBe(50);

    // Turn return pay off AFTER order placement — existing frozen order keeps ₹50
    const disableRes = await updateAppSettings({ return_pay_enabled: false, return_pay_per_km: 3 });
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
      .eq('id', orderId);
    await seedPickupCode(orderId);
    const deliveryCode = await attachDeliveryCode(orderId);

    const pickup = await verifyRiderPickupCode(riderToken, orderId, rider.id, PICKUP_CODE);
    expect(pickup.success, pickup.success ? '' : pickup.error).toBe(true);

    const before = await riderTotals(rider.id);
    const delivered = await markOrderAsDeliveredRider(riderToken, orderId, rider.id, deliveryCode);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);

    const after = await riderTotals(rider.id);
    expect(after.deliveries).toBe(before.deliveries + 1);
    expect(after.earnings).toBe(before.earnings + 50);
  });

  it('ownerConfirmDelivery credits the stored trip payout (base + return)', async () => {
    const rider = await createRider({
      name: `${TAG}-OVR-RIDER`,
      phone: uniquePhone('82'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    const phone = uniquePhone('72');
    phones.push(phone);
    const orderId = await seedOrder({
      customerName: `${TAG}-OVR`,
      phone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: rider.id,
      riderEarning: 50,
      riderBasePay: 40,
      riderReturnPay: 10,
      distanceKm: 3.3,
      durationSeconds: 900,
      lat: DELIVERY_LAT,
      lng: DELIVERY_LNG,
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    createdOrderIds.push(orderId);

    await signInAdmin();
    const before = await riderTotals(rider.id);
    const override = await ownerConfirmDelivery(orderId, 'customer took parcel, rider app offline');
    expect(override.success, override.error).toBe(true);

    const after = await riderTotals(rider.id);
    expect(after.deliveries).toBe(before.deliveries + 1);
    expect(after.earnings).toBe(before.earnings + 50);
    const afterOrder = await getOrder(orderId);
    expect(Number(afterOrder.rider_earning)).toBe(50);
  });

  it('post-pickup cancellation via cancelOrder and admin updateOrderStatus strips return pay and keeps return_leg_earning as base pay only', async () => {
    await signInAdmin();
    await updateAppSettings({ return_pay_enabled: true, return_pay_per_km: 3 });

    const rider = await createRider({
      name: `${TAG}-CAN-RIDER`,
      phone: uniquePhone('83'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    // 1. Customer cancelOrder at stage 3
    const custPhone = uniquePhone('73');
    phones.push(custPhone);
    const custOrderId = await seedOrder({
      customerName: `${TAG}-CUST-CANCEL`,
      phone: custPhone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: rider.id,
      riderEarning: 50,
      riderBasePay: 40,
      riderReturnPay: 10,
      distanceKm: 3.3,
      durationSeconds: 900,
      lat: DELIVERY_LAT,
      lng: DELIVERY_LNG,
      createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    createdOrderIds.push(custOrderId);

    integrationRequest.setCookie('customer_session', await signCustomerSession(custPhone, [custOrderId], true));
    const custCancel = await cancelOrder(custOrderId, 'Customer unreachable at gate');
    expect(custCancel.success, custCancel.success ? '' : custCancel.error).toBe(true);

    const custOrderAfter = await getOrder(custOrderId);
    expect(custOrderAfter.order_status).toBe('cancelled');
    expect(custOrderAfter.cancellation_stage).toBe(3);
    expect(Number(custOrderAfter.rider_base_pay)).toBe(40);
    expect(Number(custOrderAfter.rider_return_pay)).toBe(0);
    expect(Number(custOrderAfter.rider_earning)).toBe(40);

    const { data: custReturnRow } = await supabaseAdmin
      .from('order_returns')
      .select('return_leg_earning')
      .eq('order_id', custOrderId)
      .single();
    expect(Number(custReturnRow?.return_leg_earning)).toBe(40);

    // 2. Admin updateOrderStatus cancel at stage 3
    const adminPhone = uniquePhone('74');
    phones.push(adminPhone);
    const adminOrderId = await seedOrder({
      customerName: `${TAG}-ADM-CANCEL`,
      phone: adminPhone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: rider.id,
      riderEarning: 50,
      riderBasePay: 40,
      riderReturnPay: 10,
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

    const adminOrderAfter = await getOrder(adminOrderId);
    expect(adminOrderAfter.order_status).toBe('cancelled');
    expect(adminOrderAfter.cancellation_stage).toBe(3);
    expect(Number(adminOrderAfter.rider_base_pay)).toBe(40);
    expect(Number(adminOrderAfter.rider_return_pay)).toBe(0);
    expect(Number(adminOrderAfter.rider_earning)).toBe(40);

    const { data: adminReturnRow } = await supabaseAdmin
      .from('order_returns')
      .select('return_leg_earning')
      .eq('order_id', adminOrderId)
      .single();
    expect(Number(adminReturnRow?.return_leg_earning)).toBe(40);
  });

  it('legacy orders without breakdown preserve stored payout on delivery and post-pickup cancel, and null earning falls back to calculateTripPayout', async () => {
    await signInAdmin();
    await updateAppSettings({ return_pay_enabled: true, return_pay_per_km: 3 });

    const rider = await createRider({
      name: `${TAG}-LEG-RIDER`,
      phone: uniquePhone('84'),
      isOnline: true,
      currentLocation: { lat: DELIVERY_LAT, lng: DELIVERY_LNG },
    });
    createdRiderIds.push(rider.id);
    const riderToken = await mintRiderToken(rider);

    // 1. Legacy order with stored rider_earning=40 and null breakdown
    const legDeliverPhone = uniquePhone('75');
    phones.push(legDeliverPhone);
    const legDeliverId = await seedOrder({
      customerName: `${TAG}-LEG-DELIVER`,
      phone: legDeliverPhone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: rider.id,
      riderEarning: 40,
      riderBasePay: null,
      riderReturnPay: null,
      distanceKm: 3.3,
      durationSeconds: 900,
      lat: DELIVERY_LAT,
      lng: DELIVERY_LNG,
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    createdOrderIds.push(legDeliverId);

    const before1 = await riderTotals(rider.id);
    const d1 = await markOrderAsDeliveredRider(riderToken, legDeliverId, rider.id);
    expect(d1.success, d1.success ? '' : d1.error).toBe(true);
    const after1 = await riderTotals(rider.id);
    expect(after1.earnings).toBe(before1.earnings + 40);

    // 2. Legacy order with null rider_earning falls back to calculateTripPayout (40 + 10 = 50)
    const nullDeliverPhone = uniquePhone('76');
    phones.push(nullDeliverPhone);
    const nullDeliverId = await seedOrder({
      customerName: `${TAG}-NULL-DELIVER`,
      phone: nullDeliverPhone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: rider.id,
      riderEarning: null,
      riderBasePay: null,
      riderReturnPay: null,
      distanceKm: 3.3,
      durationSeconds: 900,
      lat: DELIVERY_LAT,
      lng: DELIVERY_LNG,
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    createdOrderIds.push(nullDeliverId);

    const before2 = await riderTotals(rider.id);
    const d2 = await markOrderAsDeliveredRider(riderToken, nullDeliverId, rider.id);
    expect(d2.success, d2.success ? '' : d2.error).toBe(true);
    const after2 = await riderTotals(rider.id);
    expect(after2.earnings).toBe(before2.earnings + 50);

    // 3. Legacy order without breakdown cancelled post-pickup keeps stored payout (40) and sets return_pay=0
    const legCancelPhone = uniquePhone('77');
    phones.push(legCancelPhone);
    const legCancelId = await seedOrder({
      customerName: `${TAG}-LEG-CANCEL`,
      phone: legCancelPhone,
      orderStatus: 'out_for_delivery',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: rider.id,
      riderEarning: 40,
      riderBasePay: null,
      riderReturnPay: null,
      distanceKm: 3.3,
      durationSeconds: 900,
      lat: DELIVERY_LAT,
      lng: DELIVERY_LNG,
      createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    createdOrderIds.push(legCancelId);

    integrationRequest.setCookie('customer_session', await signCustomerSession(legCancelPhone, [legCancelId], true));
    const cRes = await cancelOrder(legCancelId, 'Legacy cancel');
    expect(cRes.success, cRes.success ? '' : cRes.error).toBe(true);
    const legAfter = await getOrder(legCancelId);
    expect(Number(legAfter.rider_earning)).toBe(40);
    expect(Number(legAfter.rider_return_pay)).toBe(0);
    expect(legAfter.rider_base_pay).toBeNull();
  });
});

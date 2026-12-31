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
import { getWeeklyRiderPayouts } from '@/app/actions/ownerActions';
import { getDailyReport } from '@/app/actions/reportActions';
import { settleWeeklyPayout, getSettlementHistory } from '@/app/actions/settlementActions';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { getTodayIstDate } from '@/lib/reportRange';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { getRestoCoordinates } from '@/lib/validation';
import { getCurrentWeekRange } from '@/lib/weekRange';
import { mintAdminToken, signCustomerSession } from '../support/auth';
import { acquireStorefrontBaseline } from '../support/baseline';
import { integrationRequest } from '../support/requestContext';
import {
  createMenuItem,
  createRider,
  deleteCustomerByPhones,
  deleteMenuItem,
  deleteOrder,
  deleteRider,
  getOrder,
  seedBatch,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';

const TAG = `IT-DOWNPAY-${uniqueSuffix()}`;
const ITEM_PRICE = 150;
const QUANTITY = 2;
const SUBTOTAL = ITEM_PRICE * QUANTITY;
const DISTANCE_KM = 3.3;
const DELIVERY_LAT = 24.81;
const DELIVERY_LNG = 85.01;
const PEAK_INSTANT = new Date('2026-12-22T13:30:00.000Z');
// Rider config 30/20 + return 5/km + peak 15 at 3.3 km:
// base round(3.3 * 20) = 66, return round(3.3 * 5) = 17, peak 15 => 98.
const RIDER_BASE = 66;
const RIDER_RETURN = 17;
const RIDER_PEAK = 15;
const RIDER_TOTAL = 98;

let restoreBaseline: () => Promise<void>;
let menuItemId = '';
let freeDeliveryOfferId = '';
let ipCounter = 0;

const pendingOrderIds: string[] = [];
const allOrderIds: string[] = [];
const pendingRiderIds: string[] = [];
const allRiderIds: string[] = [];
const pendingBatchIds: string[] = [];
const allBatchIds: string[] = [];
const pendingPhones: string[] = [];
const allPhones: string[] = [];
const createdOfferIds: string[] = [];

function nextIp(): string {
  ipCounter += 1;
  return `10.13.${(ipCounter % 250) + 1}.${(ipCounter * 7) % 250 + 1}`;
}

function trackPhone(phone: string): string {
  pendingPhones.push(phone);
  allPhones.push(phone);
  return phone;
}

function trackOrder(orderId: string): string {
  pendingOrderIds.push(orderId);
  allOrderIds.push(orderId);
  return orderId;
}

function trackRider(riderId: string): string {
  pendingRiderIds.push(riderId);
  allRiderIds.push(riderId);
  return riderId;
}

function trackBatch(batchId: string): string {
  pendingBatchIds.push(batchId);
  allBatchIds.push(batchId);
  return batchId;
}

function inputFor(phone: string): OrderInput {
  return {
    customer_name: `${TAG}-PLACE`,
    customer_phone: phone,
    delivery_address: `${TAG} Split Pricing Avenue, Test City`,
    items: [{ id: menuItemId, name: 'Downstream Dish', price: ITEM_PRICE, quantity: QUANTITY }],
    total_amount: 1,
    payment_method: 'cod',
    lat: DELIVERY_LAT,
    lng: DELIVERY_LNG,
  };
}

async function seedPricing(): Promise<void> {
  const { error } = await supabaseAdmin
    .from('app_settings')
    .update({
      delivery_flat_upto_2_km: 20,
      delivery_per_km_above_2: 12,
      rider_base_flat_upto_2_km: 30,
      rider_base_per_km_above_2: 20,
      return_pay_enabled: true,
      return_pay_per_km: 5,
      peak_pay_enabled: true,
      peak_pay_start: '19:00',
      peak_pay_end: '21:00',
      peak_pay_amount: 15,
    })
    .eq('id', 'global');
  if (error) throw new Error(`[integration] seed pricing: ${error.message}`);
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function cleanupPending(): Promise<void> {
  const orderIds = pendingOrderIds.splice(0);
  if (orderIds.length > 0) {
    await supabaseAdmin
      .from('orders')
      .update({ batch_id: null, batch_index: null })
      .in('id', orderIds);
    for (const id of orderIds) {
      await deleteOrder(id);
    }
  }
  for (const batchId of pendingBatchIds.splice(0)) {
    await supabaseAdmin.from('batches').delete().eq('id', batchId);
  }
  for (const phone of pendingPhones.splice(0)) {
    await deleteCustomerByPhones([phone]);
  }
  for (const riderId of pendingRiderIds.splice(0)) {
    await deleteRider(riderId);
  }
}

async function countWhere(table: string, column: string, values: string[]): Promise<number> {
  if (values.length === 0) return 0;
  const { count, error } = await supabaseAdmin
    .from(table)
    .select('id', { count: 'exact', head: true })
    .in(column, values);
  if (error) throw new Error(`[integration] verify ${table}: ${error.message}`);
  return count ?? 0;
}

describe('Ticket #189 downstream rider payout regression against real DB', () => {
  beforeAll(async () => {
    process.env.NEXT_PUBLIC_ENABLE_COD = 'true';
    restoreBaseline = await acquireStorefrontBaseline();
    await seedPricing();
    const item = await createMenuItem({ name: `${TAG}-DISH`, price: ITEM_PRICE });
    menuItemId = item.id;

    const { data, error } = await supabaseAdmin
      .from('offers')
      .insert({
        type: 'free_delivery',
        label: `${TAG}-FREE`,
        config: { threshold: 100 },
        active: true,
      })
      .select('id')
      .single();
    if (error || !data) {
      throw new Error(`[integration] create free-delivery offer: ${error?.message ?? 'no row'}`);
    }
    freeDeliveryOfferId = data.id as string;
    createdOfferIds.push(freeDeliveryOfferId);
  }, 60_000);

  afterEach(async () => {
    vi.useRealTimers();
    integrationRequest.reset();
    clearTripRouteCaches();
    clearBatchMatrixCaches();
    await cleanupPending();
  });

  afterAll(async () => {
    await cleanupPending();
    if (createdOfferIds.length > 0) {
      await supabaseAdmin.from('offers').delete().in('id', createdOfferIds);
    }
    if (menuItemId) await deleteMenuItem(menuItemId);
    await restoreBaseline?.();

    expect(await countWhere('orders', 'id', allOrderIds)).toBe(0);
    expect(await countWhere('order_returns', 'order_id', allOrderIds)).toBe(0);
    expect(await countWhere('riders', 'id', allRiderIds)).toBe(0);
    expect(await countWhere('rider_settlements', 'rider_id', allRiderIds)).toBe(0);
    expect(await countWhere('batches', 'id', allBatchIds)).toBe(0);
    expect(await countWhere('customers', 'phone', allPhones)).toBe(0);
    expect(await countWhere('offers', 'id', createdOfferIds)).toBe(0);
    const { count: menuLeft } = await supabaseAdmin
      .from('menu_items')
      .select('id', { count: 'exact', head: true })
      .eq('id', menuItemId);
    expect(menuLeft ?? 0).toBe(0);
  }, 60_000);

  it('freezes rider payout on placement with differing customer/rider rates and an active free-delivery offer', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: PEAK_INSTANT });
    const phone = trackPhone(uniquePhone('91'));
    integrationRequest.setIp(nextIp());

    const created = await createOrder(inputFor(phone));
    expect(created.success, created.success ? '' : created.error).toBe(true);
    if (!created.success) return;
    trackOrder(created.data.id);

    expect(created.data.total_amount).toBe(SUBTOTAL);
    const stored = await getOrder(created.data.id);
    expect(Number(stored.delivery_fee)).toBe(0);
    expect(Number(stored.total_amount)).toBe(SUBTOTAL);
    expect(Number(stored.discount_amount)).toBe(0);
    expect(Number(stored.rider_base_pay)).toBe(RIDER_BASE);
    expect(Number(stored.rider_return_pay)).toBe(RIDER_RETURN);
    expect(Number(stored.rider_peak_pay)).toBe(RIDER_PEAK);
    expect(Number(stored.rider_earning)).toBe(RIDER_TOTAL);
    expect((stored as unknown as { applied_offers?: unknown }).applied_offers).toEqual([
      { id: freeDeliveryOfferId, type: 'free_delivery', config: { threshold: 100 } },
    ]);
  });

  it('batch combine and dissolve reprice from rider payout config and frozen peak, not customer delivery fees', async () => {
    await signInAdmin();
    const rider = await createRider({
      name: `${TAG}-BATCH-RIDER`,
      phone: trackPhone(uniquePhone('82')),
      isOnline: true,
    });
    trackRider(rider.id);

    const resto = getRestoCoordinates();
    const phoneA = trackPhone(uniquePhone('75'));
    const phoneB = trackPhone(uniquePhone('76'));

    // Solo A (1.5 km): base 30 + return round(1.5 * 5) = 8 + peak 15 = 53.
    const orderAId = trackOrder(await seedOrder({
      customerName: `${TAG}-BATCH-A`,
      phone: phoneA,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 300,
      deliveryFee: 0,
      riderId: rider.id,
      riderEarning: 53,
      riderBasePay: 30,
      riderReturnPay: 8,
      riderPeakPay: 15,
      distanceKm: 1.5,
      durationSeconds: 300,
      lat: resto.lat + 0.005,
      lng: resto.lng + 0.005,
    }));
    // Solo B (3.3 km): base 66 + return 17 + peak 20 = 103.
    const orderBId = trackOrder(await seedOrder({
      customerName: `${TAG}-BATCH-B`,
      phone: phoneB,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 310,
      deliveryFee: 10,
      riderId: null,
      riderEarning: 103,
      riderBasePay: 66,
      riderReturnPay: 17,
      riderPeakPay: 20,
      distanceKm: DISTANCE_KM,
      durationSeconds: 600,
      lat: resto.lat + 0.025,
      lng: resto.lng + 0.025,
    }));

    trackBatch(
      await seedBatch({
        orderAId,
        orderBId,
        riderId: rider.id,
        riderPhone: rider.phone,
        earningA: 45,
        earningB: 103,
        basePayA: 30,
        returnPayA: 0,
        basePayB: 66,
        returnPayB: 17,
      })
    );

    const stop1 = await getOrder(orderAId);
    const stop2 = await getOrder(orderBId);
    // Stop 1 pays base + frozen peak, no return leg.
    expect(Number(stop1.rider_base_pay)).toBe(30);
    expect(Number(stop1.rider_return_pay)).toBe(0);
    expect(Number(stop1.rider_peak_pay)).toBe(15);
    expect(Number(stop1.rider_earning)).toBe(45);
    // Stop 2 carries the return leg, all from rider config (30/20 + 5/km).
    expect(Number(stop2.rider_base_pay)).toBe(RIDER_BASE);
    expect(Number(stop2.rider_return_pay)).toBe(RIDER_RETURN);
    expect(Number(stop2.rider_peak_pay)).toBe(20);
    expect(Number(stop2.rider_earning)).toBe(103);
    expect(stop1.batch_id).toBeTruthy();
    expect(stop2.batch_id).toBe(stop1.batch_id);

    // Dissolve by cancelling stop 2 pre-dispatch: survivor regains solo return pay.
    const dissolveRes = await updateOrderStatus(orderBId, 'cancelled', 'Stop 2 cancelled pre-dispatch');
    expect(dissolveRes.success, dissolveRes.error).toBe(true);

    const survivor = await getOrder(orderAId);
    expect(Number(survivor.rider_base_pay)).toBe(30);
    expect(Number(survivor.rider_return_pay)).toBe(8);
    expect(Number(survivor.rider_peak_pay)).toBe(15);
    expect(Number(survivor.rider_earning)).toBe(53);
  });

  it('stage-3 cancellation retains base pay, strips return/peak, and prices the return leg from rider config base rules', async () => {
    const rider = await createRider({
      name: `${TAG}-CANCEL-RIDER`,
      phone: trackPhone(uniquePhone('83')),
      isOnline: true,
    });
    trackRider(rider.id);

    async function seedPickedUpOrder(phonePrefix: string, label: string): Promise<{ id: string; phone: string }> {
      const phone = trackPhone(uniquePhone(phonePrefix));
      const id = trackOrder(await seedOrder({
        customerName: `${TAG}-${label}`,
        phone,
        orderStatus: 'out_for_delivery',
        paymentMethod: 'cod',
        paymentStatus: 'pending',
        totalAmount: 310,
        deliveryFee: 10,
        riderId: rider.id,
        riderEarning: RIDER_TOTAL,
        riderBasePay: RIDER_BASE,
        riderReturnPay: RIDER_RETURN,
        riderPeakPay: RIDER_PEAK,
        distanceKm: DISTANCE_KM,
        durationSeconds: 900,
        lat: DELIVERY_LAT,
        lng: DELIVERY_LNG,
        createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        pickupOtpVerifiedAt: new Date().toISOString(),
      }));
      return { id, phone };
    }

    const customerOrder = await seedPickedUpOrder('73', 'CUST-CANCEL');
    integrationRequest.setCookie(
      'customer_session',
      await signCustomerSession(customerOrder.phone, [customerOrder.id], true),
    );
    const customerCancel = await cancelOrder(customerOrder.id, 'Customer unreachable');
    expect(customerCancel.success, customerCancel.success ? '' : customerCancel.error).toBe(true);

    const customerAfter = await getOrder(customerOrder.id);
    expect(customerAfter.cancellation_stage).toBe(3);
    expect(Number(customerAfter.rider_base_pay)).toBe(RIDER_BASE);
    expect(Number(customerAfter.rider_return_pay)).toBe(0);
    expect(Number(customerAfter.rider_peak_pay)).toBe(0);
    expect(Number(customerAfter.rider_earning)).toBe(RIDER_BASE);
    const { data: customerReturn } = await supabaseAdmin
      .from('order_returns')
      .select('return_leg_earning')
      .eq('order_id', customerOrder.id)
      .single();
    // Base-pay rule round(3.3 * 20) = 66, not the ₹10 customer delivery fee.
    expect(Number(customerReturn?.return_leg_earning)).toBe(RIDER_BASE);

    const adminOrder = await seedPickedUpOrder('74', 'ADMIN-CANCEL');
    await signInAdmin();
    const adminCancel = await updateOrderStatus(adminOrder.id, 'cancelled', 'Admin stage-3 cancel');
    expect(adminCancel.success, adminCancel.error).toBe(true);

    const adminAfter = await getOrder(adminOrder.id);
    expect(adminAfter.cancellation_stage).toBe(3);
    expect(Number(adminAfter.rider_base_pay)).toBe(RIDER_BASE);
    expect(Number(adminAfter.rider_return_pay)).toBe(0);
    expect(Number(adminAfter.rider_peak_pay)).toBe(0);
    expect(Number(adminAfter.rider_earning)).toBe(RIDER_BASE);
    const { data: adminReturn } = await supabaseAdmin
      .from('order_returns')
      .select('return_leg_earning')
      .eq('order_id', adminOrder.id)
      .single();
    expect(Number(adminReturn?.return_leg_earning)).toBe(RIDER_BASE);
  });

  it('delivered settlement and daily report keep frozen rider payout and reflect the owner-funded gap', async () => {
    await signInAdmin();
    const today = getTodayIstDate();
    const reportBefore = await getDailyReport({ start: today, end: today });
    expect(reportBefore.success, reportBefore.error).toBe(true);
    const beforeDay = reportBefore.data?.days[0];
    expect(beforeDay).toBeDefined();

    const rider = await createRider({
      name: `${TAG}-SETTLE-RIDER`,
      phone: trackPhone(uniquePhone('84')),
      isOnline: true,
    });
    trackRider(rider.id);
    const weeks = getCurrentWeekRange();
    const nowIso = new Date().toISOString();

    // Free-delivery order: ₹0 customer fee, ₹98 frozen rider payout.
    trackOrder(await seedOrder({
      customerName: `${TAG}-SETTLE-FREE`,
      phone: trackPhone(uniquePhone('85')),
      orderStatus: 'delivered',
      paymentStatus: 'paid',
      paymentMethod: 'cod',
      totalAmount: 400,
      deliveryFee: 0,
      riderId: rider.id,
      riderEarning: RIDER_TOTAL,
      riderBasePay: RIDER_BASE,
      riderReturnPay: RIDER_RETURN,
      riderPeakPay: RIDER_PEAK,
      distanceKm: DISTANCE_KM,
      deliveredAt: nowIso,
      createdAt: nowIso,
    }));
    // Low-fee order: ₹10 customer fee, same ₹98 frozen rider payout.
    trackOrder(await seedOrder({
      customerName: `${TAG}-SETTLE-LOW`,
      phone: trackPhone(uniquePhone('86')),
      orderStatus: 'delivered',
      paymentStatus: 'paid',
      paymentMethod: 'cod',
      totalAmount: 410,
      deliveryFee: 10,
      riderId: rider.id,
      riderEarning: RIDER_TOTAL,
      riderBasePay: RIDER_BASE,
      riderReturnPay: RIDER_RETURN,
      riderPeakPay: RIDER_PEAK,
      distanceKm: DISTANCE_KM,
      deliveredAt: nowIso,
      createdAt: nowIso,
    }));

    // Daily report delta: revenue excludes delivery fee (400 + 400 = 800),
    // rider payout is frozen (98 + 98 = 196), gross revenue 810 - 196 = 614.
    const reportAfter = await getDailyReport({ start: today, end: today });
    expect(reportAfter.success, reportAfter.error).toBe(true);
    const afterDay = reportAfter.data?.days[0];
    expect(afterDay).toBeDefined();
    expect((afterDay?.revenue ?? 0) - (beforeDay?.revenue ?? 0)).toBe(800);
    expect((afterDay?.riderPayout ?? 0) - (beforeDay?.riderPayout ?? 0)).toBe(RIDER_TOTAL * 2);
    expect((afterDay?.netMargin ?? 0) - (beforeDay?.netMargin ?? 0)).toBe(614);
    expect((reportAfter.data?.totals.totalRevenue ?? 0) - (reportBefore.data?.totals.totalRevenue ?? 0)).toBe(800);

    // Weekly payouts aggregate frozen breakdown only.
    const weekly = await getWeeklyRiderPayouts();
    expect(weekly.success, weekly.error).toBe(true);
    const payoutRow = weekly.data?.find((row) => row.riderId === rider.id);
    expect(payoutRow).toMatchObject({
      weekDeliveries: 2,
      deliveredEarnings: RIDER_TOTAL * 2,
      deliveredBasePay: RIDER_BASE * 2,
      deliveredReturnPay: RIDER_RETURN * 2,
      deliveredPeakPay: RIDER_PEAK * 2,
      weekDeliveryFees: RIDER_TOTAL * 2,
    });

    // Simulate a pre-ledger rider: legacy weekly settlement applies only before facts exist.
    const { error: clearFactsError } = await supabaseAdmin
      .from('rider_earnings')
      .delete()
      .eq('rider_id', rider.id);
    expect(clearFactsError).toBeNull();

    // Settlement snapshots the same frozen breakdown and pays ₹196.
    const settled = await settleWeeklyPayout({
      riderId: rider.id,
      weekStart: weeks.weekStart,
      weekEnd: weeks.weekEnd,
      notes: `${TAG} downstream settlement`,
    });
    expect(settled.success, settled.success ? '' : settled.error).toBe(true);

    const { data: dbSettlement, error: settlementError } = await supabaseAdmin
      .from('rider_settlements')
      .select('total_earnings, total_amount, delivered_base_pay, delivered_return_pay, delivered_peak_pay')
      .eq('rider_id', rider.id)
      .eq('week_start', weeks.weekStart)
      .single();
    expect(settlementError).toBeNull();
    expect(Number(dbSettlement?.total_earnings)).toBe(RIDER_TOTAL * 2);
    expect(Number(dbSettlement?.total_amount)).toBe(RIDER_TOTAL * 2);
    expect(Number(dbSettlement?.delivered_base_pay)).toBe(RIDER_BASE * 2);
    expect(Number(dbSettlement?.delivered_return_pay)).toBe(RIDER_RETURN * 2);
    expect(Number(dbSettlement?.delivered_peak_pay)).toBe(RIDER_PEAK * 2);

    const history = await getSettlementHistory(rider.id);
    expect(history.success, history.error).toBe(true);
    expect(history.data).toHaveLength(1);
    expect(history.data?.[0]).toMatchObject({
      total_earnings: RIDER_TOTAL * 2,
      cash_paid: RIDER_TOTAL * 2,
      delivered_base_pay: RIDER_BASE * 2,
      delivered_return_pay: RIDER_RETURN * 2,
      delivered_peak_pay: RIDER_PEAK * 2,
      penalties_applied: 0,
      debt_carried: 0,
    });
  });
});

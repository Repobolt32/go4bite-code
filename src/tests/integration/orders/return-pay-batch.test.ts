import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/license', () => ({
  getLicenseState: vi.fn(async () => 'active'),
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: vi.fn(async () => ({
    distanceKm: 2.2,
    durationSeconds: 420,
    polyline: null,
  })),
  getGoogleMapsTripRouteData: vi.fn(async () => ({
    distanceKm: 2.8,
    durationSeconds: 540,
    polyline: null,
  })),
  getGoogleMapsRouteDataForAddress: vi.fn(async () => ({
    distanceKm: 2.2,
    durationSeconds: 420,
    polyline: null,
  })),
}));

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
}));

import { updateOrderStatus } from '@/app/actions/adminActions';
import { updateAppSettings } from '@/app/actions/settingsActions';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { getRestoCoordinates } from '@/lib/validation';
import { mintAdminToken } from '../support/auth';
import { acquireStorefrontBaseline } from '../support/baseline';
import { integrationRequest } from '../support/requestContext';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  getOrder,
  seedBatch,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';

const TAG = `IT-RET-BATCH-${uniqueSuffix()}`;

let restoreBaseline: () => Promise<void>;
const createdOrderIds: string[] = [];
const createdBatchIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function getBatchRow(batchId: string) {
  const { data, error } = await supabaseAdmin
    .from('batches')
    .select('id, order_ids, stop_order, trip_distance_km')
    .eq('id', batchId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read batch ${batchId}: ${error.message}`);
  return data;
}

describe('Ticket #179 batched return pay (last stop only) against real DB', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
  }, 60_000);

  afterEach(async () => {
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
    await restoreBaseline?.();
  }, 60_000);

  it('direct-seeded batch keeps return pay on the last stop only', async () => {
    await signInAdmin();
    const saveRes = await updateAppSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    expect(saveRes.success, saveRes.error).toBe(true);

    const resto = getRestoCoordinates();
    const rider = await createRider({
      name: `${TAG}-COMB-RIDER`,
      phone: uniquePhone('85'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    // Order A is held anchor and nearer (1.5 km -> solo base 20 + return 5 = 25)
    // Order B is unassigned and farther (3.3 km -> solo base 40 + return 10 = 50)
    // Stop 1 = A (index 1, no return pay), Stop 2 = B (index 2, gets return pay 10).
    const phoneA = uniquePhone('71');
    const phoneB = uniquePhone('72');
    phones.push(phoneA, phoneB);

    const orderAId = await seedOrder({
      customerName: `${TAG}-COMB-A`,
      phone: phoneA,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 220,
      deliveryFee: 20,
      riderId: rider.id,
      riderEarning: 25,
      riderBasePay: 20,
      riderReturnPay: 5,
      distanceKm: 1.5,
      durationSeconds: 300,
      lat: resto.lat + 0.005,
      lng: resto.lng + 0.005,
    });
    const orderBId = await seedOrder({
      customerName: `${TAG}-COMB-B`,
      phone: phoneB,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 240,
      deliveryFee: 40,
      riderId: null,
      riderEarning: 50,
      riderBasePay: 40,
      riderReturnPay: 10,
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
      earningA: 20,
      earningB: 50,
      basePayA: 20,
      returnPayA: 0,
      basePayB: 40,
      returnPayB: 10,
    });
    createdBatchIds.push(batchId);

    const stop1 = await getOrder(orderAId);
    const stop2 = await getOrder(orderBId);

    expect(stop1.rider_base_pay).not.toBeNull();
    expect(Number(stop1.rider_base_pay)).toBe(20);
    expect(Number(stop1.rider_return_pay)).toBe(0);
    expect(Number(stop1.rider_earning)).toBe(20);

    expect(Number(stop2.rider_base_pay)).toBe(40);
    expect(Number(stop2.rider_return_pay)).toBe(10);
    expect(Number(stop2.rider_earning)).toBe(50);

    const batchRow = await getBatchRow(batchId);
    expect(batchRow?.stop_order).toEqual([orderAId, orderBId]);
  });

  it('held-pair batch swaps canonical stops and moves return pay to stop 2, and cancellation cleanup restores survivor solo return pay', async () => {
    await signInAdmin();
    const saveRes = await updateAppSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    expect(saveRes.success, saveRes.error).toBe(true);

    const resto = getRestoCoordinates();
    const rider = await createRider({
      name: `${TAG}-HELD-RIDER`,
      phone: uniquePhone('86'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    // Order A is farther (2.2 km -> base 26, solo return 7 = 33)
    // Order B is nearer (1.5 km -> base 20, solo return 5 = 25)
    // Canonical stop ordering puts B at stop 1 (index 1) and A at stop 2 (index 2).
    const phoneA = uniquePhone('73');
    const phoneB = uniquePhone('74');
    phones.push(phoneA, phoneB);

    const orderAId = await seedOrder({
      customerName: `${TAG}-HELD-A`,
      phone: phoneA,
      orderStatus: 'preparing',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 226,
      deliveryFee: 26,
      riderId: rider.id,
      riderEarning: 33,
      riderBasePay: 26,
      riderReturnPay: 7,
      distanceKm: 2.2,
      durationSeconds: 420,
      lat: resto.lat + 0.015,
      lng: resto.lng + 0.015,
    });
    const orderBId = await seedOrder({
      customerName: `${TAG}-HELD-B`,
      phone: phoneB,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 220,
      deliveryFee: 20,
      riderId: rider.id,
      riderEarning: 25,
      riderBasePay: 20,
      riderReturnPay: 5,
      distanceKm: 1.5,
      durationSeconds: 300,
      lat: resto.lat + 0.005,
      lng: resto.lng + 0.005,
    });
    createdOrderIds.push(orderAId, orderBId);

    const batchId = await seedBatch({
      orderAId: orderBId,
      orderBId: orderAId,
      riderId: rider.id,
      riderPhone: rider.phone,
      stopOrder: [orderBId, orderAId],
      earningA: 20,
      earningB: 33,
      basePayA: 20,
      returnPayA: 0,
      basePayB: 26,
      returnPayB: 7,
      heldPair: true,
    });
    createdBatchIds.push(batchId);

    const batchedB = await getOrder(orderBId);
    const batchedA = await getOrder(orderAId);
    expect(Number(batchedB.rider_base_pay)).toBe(20);
    expect(Number(batchedB.rider_return_pay)).toBe(0);
    expect(Number(batchedB.rider_earning)).toBe(20);

    expect(Number(batchedA.rider_base_pay)).toBe(26);
    expect(Number(batchedA.rider_return_pay)).toBe(7);
    expect(Number(batchedA.rider_earning)).toBe(33);

    // Cancel stop 2 (A) pre-dispatch -> batch dissolves and stop 1 (B, survivor) regains solo return pay (₹5 -> total ₹25)
    const cancelRes = await updateOrderStatus(orderAId, 'cancelled', 'Stop 2 cancelled pre-dispatch');
    expect(cancelRes.success, cancelRes.error).toBe(true);

    const survivor = await getOrder(orderBId);
    expect(Number(survivor.rider_base_pay)).toBe(20);
    expect(Number(survivor.rider_return_pay)).toBe(5);
    expect(Number(survivor.rider_earning)).toBe(25);
    expect(await getBatchRow(batchId)).toBeNull();
  });

  it('cancellation cleanup also restores stop 2 solo return pay when stop 1 is cancelled pre-dispatch', async () => {
    await signInAdmin();
    const saveRes = await updateAppSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    expect(saveRes.success, saveRes.error).toBe(true);

    const resto = getRestoCoordinates();
    const rider = await createRider({
      name: `${TAG}-DISS1-RIDER`,
      phone: uniquePhone('87'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    const phoneA = uniquePhone('75');
    const phoneB = uniquePhone('76');
    phones.push(phoneA, phoneB);

    const orderAId = await seedOrder({
      customerName: `${TAG}-DISS1-A`,
      phone: phoneA,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 220,
      deliveryFee: 20,
      riderId: rider.id,
      riderEarning: 25,
      riderBasePay: 20,
      riderReturnPay: 5,
      distanceKm: 1.5,
      durationSeconds: 300,
      lat: resto.lat + 0.005,
      lng: resto.lng + 0.005,
    });
    const orderBId = await seedOrder({
      customerName: `${TAG}-DISS1-B`,
      phone: phoneB,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 226,
      deliveryFee: 26,
      riderId: null,
      riderEarning: 33,
      riderBasePay: 26,
      riderReturnPay: 7,
      distanceKm: 2.2,
      durationSeconds: 420,
      lat: resto.lat + 0.015,
      lng: resto.lng + 0.015,
    });
    createdOrderIds.push(orderAId, orderBId);

    const batchId = await seedBatch({
      orderAId,
      orderBId,
      riderId: rider.id,
      riderPhone: rider.phone,
      earningA: 20,
      earningB: 33,
      basePayA: 20,
      returnPayA: 0,
      basePayB: 26,
      returnPayB: 7,
    });
    createdBatchIds.push(batchId);

    const cancelRes = await updateOrderStatus(orderAId, 'cancelled', 'Stop 1 cancelled pre-dispatch');
    expect(cancelRes.success, cancelRes.error).toBe(true);

    const survivorB = await getOrder(orderBId);
    expect(Number(survivorB.rider_base_pay)).toBe(26);
    expect(Number(survivorB.rider_return_pay)).toBe(7);
    expect(Number(survivorB.rider_earning)).toBe(33);
    expect(await getBatchRow(batchId)).toBeNull();
  });

  it('keeps zero return pay on both stops when return pay is disabled', async () => {
    await signInAdmin();
    const saveRes = await updateAppSettings({ return_pay_enabled: false, return_pay_per_km: 3 });
    expect(saveRes.success, saveRes.error).toBe(true);

    const resto = getRestoCoordinates();
    const rider = await createRider({
      name: `${TAG}-OFF-RIDER`,
      phone: uniquePhone('88'),
      isOnline: true,
    });
    createdRiderIds.push(rider.id);

    const phoneA = uniquePhone('77');
    const phoneB = uniquePhone('78');
    phones.push(phoneA, phoneB);

    const orderAId = await seedOrder({
      customerName: `${TAG}-OFF-A`,
      phone: phoneA,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 220,
      deliveryFee: 20,
      riderId: rider.id,
      riderEarning: 20,
      riderBasePay: 20,
      riderReturnPay: 0,
      distanceKm: 1.5,
      durationSeconds: 300,
      lat: resto.lat + 0.005,
      lng: resto.lng + 0.005,
    });
    const orderBId = await seedOrder({
      customerName: `${TAG}-OFF-B`,
      phone: phoneB,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      totalAmount: 226,
      deliveryFee: 26,
      riderId: null,
      riderEarning: 26,
      riderBasePay: 26,
      riderReturnPay: 0,
      distanceKm: 2.2,
      durationSeconds: 420,
      lat: resto.lat + 0.015,
      lng: resto.lng + 0.015,
    });
    createdOrderIds.push(orderAId, orderBId);

    const batchId = await seedBatch({
      orderAId,
      orderBId,
      riderId: rider.id,
      riderPhone: rider.phone,
      earningA: 20,
      earningB: 26,
      basePayA: 20,
      returnPayA: 0,
      basePayB: 26,
      returnPayB: 0,
    });
    createdBatchIds.push(batchId);

    const stop1 = await getOrder(orderAId);
    const stop2 = await getOrder(orderBId);
    expect(Number(stop1.rider_base_pay)).toBe(20);
    expect(Number(stop1.rider_return_pay)).toBe(0);
    expect(Number(stop1.rider_earning)).toBe(20);
    expect(Number(stop2.rider_base_pay)).toBe(26);
    expect(Number(stop2.rider_return_pay)).toBe(0);
    expect(Number(stop2.rider_earning)).toBe(26);
  });
});

import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/license', () => ({
  getLicenseState: vi.fn(async () => 'active'),
  getLicensePlanInfo: vi.fn(async () => ({
    planId: 'starter',
    includedOrders: null,
    overageRateINR: 0,
  })),
}));

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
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
  getGoogleMapsRouteMatrixData: vi.fn(async () => null),
  getGoogleMapsRouteDataForAddress: vi.fn(async () => ({
    distanceKm: 2.2,
    durationSeconds: 420,
    polyline: null,
  })),
}));

import { dispatchOrder, getOrdersForOwner, getOwnerDashboardSnapshot } from '@/app/actions/ownerActions';
import { cancelOrderByOwner } from '@/app/actions/ownerOrderCancelActions';
import {
  acceptSecondOrderOffer,
  getOffersForRider,
  getRiderDashboardData,
  markOrderAsDeliveredRider,
  verifyRiderPickupCode,
} from '@/app/actions/riderActions.server';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { soloMetricsForInvalidPrePickupBatch } from '@/lib/batchDissolution';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { encryptPickupOtp, hashPickupOtp } from '@/lib/pickupOtp';
import { resetRateLimits } from '@/lib/rateLimit';
import { fetchActiveOrders } from '@/lib/riderDashboardRead';
import { getRestoCoordinates } from '@/lib/validation';
import { mintAdminToken, mintRiderToken } from '../support/auth';
import { acquireStorefrontBaseline } from '../support/baseline';
import { integrationRequest } from '../support/requestContext';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  getOrder,
  resolveRestaurantId,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-LEGACY-BATCH-${uniqueSuffix()}`;
const STOP1_CODE = '4821';
const STOP2_CODE = '7392';

let restoreBaseline: () => Promise<void>;
const createdOrderIds: string[] = [];
const createdBatchIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

function resto() {
  return getRestoCoordinates();
}

function futureIso(minutes = 30): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function pastIso(minutes = 10): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

async function dbNowIso(): Promise<string> {
  const { data, error } = await supabaseAdmin.rpc('db_now');
  if (error || typeof data !== 'string') {
    throw new Error(`[integration] db_now failed: ${error?.message ?? 'non-string result'}`);
  }
  return data;
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function newRider() {
  const r = resto();
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('86'),
    isOnline: true,
    currentLocation: { lat: r.lat, lng: r.lng },
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function newOrder(overrides: Partial<SeedOrderInput> = {}) {
  const phone = uniquePhone('79');
  phones.push(phone);
  const r = resto();
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER-${uniqueSuffix()}`,
    phone,
    orderStatus: 'ready',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    totalAmount: 240,
    deliveryFee: 40,
    restaurantId: await resolveRestaurantId(),
    distanceKm: 5,
    durationSeconds: 900,
    lat: r.lat + 0.004,
    lng: r.lng,
    prepDeadline: futureIso(30),
    etaMinutes: 20,
    createdAt: pastIso(20),
    foodReadyAt: pastIso(2),
    riderEarning: 35,
    riderBasePay: 20,
    riderReturnPay: 0,
    riderPeakPay: 15,
    ...overrides,
  });
  createdOrderIds.push(id);
  const { error } = await supabaseAdmin
    .from('orders')
    .update({ route_polyline: 'integration-test-polyline' })
    .eq('id', id);
  if (error) throw new Error(`[integration] seed route polyline: ${error.message}`);
  return { id, phone };
}

async function patchOrder(orderId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin.from('orders').update(patch).eq('id', orderId);
  if (error) throw new Error(`[integration] patch order ${orderId}: ${error.message}`);
}

async function seedPickupCode(orderId: string, code: string): Promise<void> {
  const restaurantId = await resolveRestaurantId();
  const { error } = await supabaseAdmin.from('order_pickup_codes').insert({
    order_id: orderId,
    restaurant_id: restaurantId,
    code_hash: hashPickupOtp(code, orderId),
    code_enc: encryptPickupOtp(code),
  });
  if (error) throw new Error(`[integration] seed pickup code: ${error.message}`);
}

async function createBatch(riderId: string, orderIds: string[]): Promise<string> {
  const batchId = randomUUID();
  const { error } = await supabaseAdmin.from('batches').insert({
    id: batchId,
    rider_id: riderId,
    order_ids: orderIds,
    created_by: 'integration-test',
  });
  if (error) throw new Error(`[integration] create batch: ${error.message}`);
  createdBatchIds.push(batchId);
  return batchId;
}

async function attachToBatch(orderId: string, batchId: string, batchIndex: number): Promise<void> {
  await patchOrder(orderId, { batch_id: batchId, batch_index: batchIndex });
}

async function getBatchRow(batchId: string) {
  const { data, error } = await supabaseAdmin
    .from('batches')
    .select('id, rider_id, order_ids')
    .eq('id', batchId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read batch ${batchId}: ${error.message}`);
  return data;
}

async function getPickupCodeRow(orderId: string): Promise<{
  closed_at: string | null;
  closed_reason: string | null;
} | null> {
  const { data, error } = await supabaseAdmin
    .from('order_pickup_codes')
    .select('closed_at, closed_reason')
    .eq('order_id', orderId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read pickup code ${orderId}: ${error.message}`);
  return data as { closed_at: string | null; closed_reason: string | null } | null;
}

async function setRiderAt(riderId: string, lat: number, lng: number): Promise<void> {
  const { error } = await supabaseAdmin
    .from('riders')
    .update({
      current_location: { lat, lng },
      location_updated_at: await dbNowIso(),
      is_online: true,
    })
    .eq('id', riderId);
  if (error) throw new Error(`[integration] set rider location: ${error.message}`);
}

async function setPayoutSettings(patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin
    .from('app_settings')
    .update(patch)
    .eq('id', 'global');
  if (error) throw new Error(`[integration] update payout settings: ${error.message}`);
}

async function setBaselinePayoutSettings(): Promise<void> {
  await setPayoutSettings({
    rider_base_flat_upto_2_km: 20,
    rider_base_per_km_above_2: 12,
    return_pay_enabled: false,
    return_pay_per_km: 3,
    peak_pay_enabled: false,
    peak_pay_start: null,
    peak_pay_end: null,
    peak_pay_amount: 0,
  });
}

async function setupBatchedPair(options: {
  stop1?: Partial<SeedOrderInput>;
  stop2?: Partial<SeedOrderInput>;
} = {}) {
  const rider = await newRider();
  const r = resto();
  const stop1 = await newOrder({
    orderStatus: 'ready',
    riderId: rider.id,
    distanceKm: 5,
    durationSeconds: 900,
    riderEarning: 35,
    riderBasePay: 20,
    riderReturnPay: 0,
    riderPeakPay: 15,
    lat: r.lat + 0.004,
    lng: r.lng,
    ...options.stop1,
  });
  const stop2 = await newOrder({
    orderStatus: 'ready',
    riderId: rider.id,
    distanceKm: 3,
    durationSeconds: 840,
    riderEarning: 40,
    riderBasePay: 20,
    riderReturnPay: 10,
    riderPeakPay: 10,
    lat: r.lat + 0.009,
    lng: r.lng,
    ...options.stop2,
  });
  const batchId = await createBatch(rider.id, [stop1.id, stop2.id]);
  await attachToBatch(stop1.id, batchId, 1);
  await attachToBatch(stop2.id, batchId, 2);
  await seedPickupCode(stop1.id, STOP1_CODE);
  await seedPickupCode(stop2.id, STOP2_CODE);
  return { rider, stop1, stop2, batchId, token: await mintRiderToken(rider) };
}

describe('Ticket #215 legacy invalid-batch normalization on write paths (hosted DB)', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
  }, 60_000);

  afterEach(async () => {
    integrationRequest.reset();
    resetRateLimits();
    clearTripRouteCaches();
    clearBatchMatrixCaches();
    await setBaselinePayoutSettings().catch(() => undefined);

    if (createdOrderIds.length > 0) {
      const { data: orderBatchRows } = await supabaseAdmin
        .from('orders')
        .select('batch_id')
        .in('id', createdOrderIds);
      for (const row of orderBatchRows ?? []) {
        const batchId = (row as { batch_id: string | null }).batch_id;
        if (batchId && !createdBatchIds.includes(batchId)) createdBatchIds.push(batchId);
      }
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

  it('owner dispatch normalizes an orphan pre-pickup batch with no existing sibling and restores solo metrics before dispatch', async () => {
    await signInAdmin();
    const rider = await newRider();
    const order = await newOrder({
      riderId: rider.id,
      distanceKm: 5,
      riderPeakPay: 15,
      riderEarning: 35,
      riderBasePay: 20,
      riderReturnPay: 0,
    });
    const staleBatchId = await createBatch(rider.id, [randomUUID()]);
    await attachToBatch(order.id, staleBatchId, 1);
    await seedPickupCode(order.id, STOP1_CODE);

    const result = await dispatchOrder(order.id);
    expect(result.success, result.success ? '' : result.error).toBe(true);
    expect(result.dispatchedVia).toBe('rider');

    const row = await getOrder(order.id);
    expect(row.order_status).toBe('out_for_delivery');
    expect(row.pickup_otp_verified_at).toBeTruthy();
    expect(row.manual_dispatch).toBe(true);
    expect(row.batch_id).toBeNull();
    expect(row.batch_index).toBeNull();
    // Solo: round(5 * 12) = 60 base + frozen peak 15 = 75; mocked route 420s => ETA 7.
    expect(row.rider_base_pay).toBe(60);
    expect(row.rider_return_pay).toBe(0);
    expect(row.rider_peak_pay).toBe(15);
    expect(row.rider_earning).toBe(75);
    expect(row.duration_seconds).toBe(420);
    expect(row.eta_minutes).toBe(7);
    expect(await getBatchRow(staleBatchId)).toBeNull();
    expect((await getPickupCodeRow(order.id))?.closed_reason).toBe('dispatched');
  });

  it('owner dispatch normalizes an orphan stale batch for an offline rider instead of refusing RIDER_OFFLINE', async () => {
    await signInAdmin();
    const rider = await newRider();
    const r = resto();
    const order = await newOrder({
      riderId: rider.id,
      distanceKm: 5,
      riderPeakPay: 15,
      riderEarning: 35,
      riderBasePay: 20,
      riderReturnPay: 0,
      lat: r.lat + 0.004,
      lng: r.lng,
    });
    const staleBatchId = await createBatch(rider.id, [randomUUID()]);
    await attachToBatch(order.id, staleBatchId, 1);
    await seedPickupCode(order.id, STOP1_CODE);
    const { error } = await supabaseAdmin.from('riders').update({ is_online: false }).eq('id', rider.id);
    if (error) throw new Error(`[integration] mark rider offline: ${error.message}`);

    const result = await dispatchOrder(order.id);
    expect(result.success, result.success ? '' : result.error).toBe(true);

    const row = await getOrder(order.id);
    expect(row.order_status).toBe('out_for_delivery');
    expect(row.batch_id).toBeNull();
    expect(row.batch_index).toBeNull();
    expect(row.rider_earning).toBe(75);
    expect(row.duration_seconds).toBe(420);
    expect(row.eta_minutes).toBe(7);
    expect(await getBatchRow(staleBatchId)).toBeNull();
  });

  it('owner dispatch still refuses RIDER_OFFLINE for a valid batched pair with an offline rider', async () => {
    await signInAdmin();
    const { rider, stop1, stop2, batchId } = await setupBatchedPair();
    const { error } = await supabaseAdmin.from('riders').update({ is_online: false }).eq('id', rider.id);
    if (error) throw new Error(`[integration] mark rider offline: ${error.message}`);

    const beforeStop1 = await getOrder(stop1.id);
    const beforeStop2 = await getOrder(stop2.id);
    const beforeBatch = await getBatchRow(batchId);

    const result = await dispatchOrder(stop1.id);
    expect(result.success).toBe(false);
    expect((result as { code?: string }).code).toBe('RIDER_OFFLINE');

    expect(await getOrder(stop1.id)).toEqual(beforeStop1);
    expect(await getOrder(stop2.id)).toEqual(beforeStop2);
    expect(await getBatchRow(batchId)).toEqual(beforeBatch);
  });

  it('rider pickup verification normalizes a stale cancelled sibling, leaves cancelled earnings untouched, and restores the ready survivor solo', async () => {
    const rider = await newRider();
    const survivor = await newOrder({
      riderId: rider.id,
      distanceKm: 3,
      riderPeakPay: 10,
      riderEarning: 40,
      riderBasePay: 20,
      riderReturnPay: 10,
    });
    const cancelledSibling = await newOrder({
      orderStatus: 'cancelled',
      riderId: rider.id,
      distanceKm: 4,
      riderPeakPay: 5,
      riderEarning: 53,
      riderBasePay: 48,
      riderReturnPay: 0,
    });
    const batchId = await createBatch(rider.id, [survivor.id, cancelledSibling.id]);
    await attachToBatch(survivor.id, batchId, 1);
    await attachToBatch(cancelledSibling.id, batchId, 2);
    await seedPickupCode(survivor.id, STOP1_CODE);
    const token = await mintRiderToken(rider);

    const verify = await verifyRiderPickupCode(token, survivor.id, rider.id, STOP1_CODE);
    expect(verify.success, verify.success ? '' : verify.error).toBe(true);

    const row = await getOrder(survivor.id);
    expect(row.order_status).toBe('out_for_delivery');
    expect(row.batch_id).toBeNull();
    expect(row.batch_index).toBeNull();
    expect(row.rider_base_pay).toBe(36);
    expect(row.rider_return_pay).toBe(0);
    expect(row.rider_peak_pay).toBe(10);
    expect(row.rider_earning).toBe(46);
    expect(row.duration_seconds).toBe(420);
    expect(row.eta_minutes).toBe(7);

    const cancelled = await getOrder(cancelledSibling.id);
    expect(cancelled.order_status).toBe('cancelled');
    expect(cancelled.batch_id).toBeNull();
    expect(cancelled.batch_index).toBeNull();
    expect(cancelled.rider_earning).toBe(53);
    expect(cancelled.rider_base_pay).toBe(48);
    expect(cancelled.rider_return_pay).toBe(0);
    expect(await getBatchRow(batchId)).toBeNull();
  });

  it('normalizes a non-ready assigned sibling while nothing is collected and restores both active survivors solo', async () => {
    await signInAdmin();
    const rider = await newRider();
    const selected = await newOrder({ riderId: rider.id, distanceKm: 3, riderPeakPay: 10 });
    const sibling = await newOrder({
      orderStatus: 'preparing',
      riderId: rider.id,
      distanceKm: 5,
      riderPeakPay: 15,
    });
    const batchId = await createBatch(rider.id, [selected.id, sibling.id]);
    await attachToBatch(selected.id, batchId, 1);
    await attachToBatch(sibling.id, batchId, 2);
    await seedPickupCode(selected.id, STOP1_CODE);

    const result = await dispatchOrder(selected.id);
    expect(result.success, result.success ? '' : result.error).toBe(true);

    const selectedRow = await getOrder(selected.id);
    expect(selectedRow.order_status).toBe('out_for_delivery');
    expect(selectedRow.batch_id).toBeNull();
    expect(selectedRow.batch_index).toBeNull();
    expect(selectedRow.rider_earning).toBe(46);

    const siblingRow = await getOrder(sibling.id);
    expect(siblingRow.order_status).toBe('preparing');
    expect(siblingRow.batch_id).toBeNull();
    expect(siblingRow.batch_index).toBeNull();
    expect(siblingRow.rider_earning).toBe(75);
    expect(siblingRow.rider_base_pay).toBe(60);
    expect(await getBatchRow(batchId)).toBeNull();
  });

  it('normalizes a held sibling owned by another rider without duplicating assignments or blocking the parcel', async () => {
    await signInAdmin();
    const riderA = await newRider();
    const riderB = await newRider();
    const selected = await newOrder({ riderId: riderA.id, distanceKm: 5, riderPeakPay: 15 });
    const heldByOther = await newOrder({ riderId: riderB.id, distanceKm: 3, riderPeakPay: 10 });
    const batchId = await createBatch(riderA.id, [selected.id, heldByOther.id]);
    await attachToBatch(selected.id, batchId, 1);
    await attachToBatch(heldByOther.id, batchId, 2);
    await seedPickupCode(selected.id, STOP1_CODE);

    const result = await dispatchOrder(selected.id);
    expect(result.success, result.success ? '' : result.error).toBe(true);

    const selectedRow = await getOrder(selected.id);
    const otherRow = await getOrder(heldByOther.id);
    expect(selectedRow.order_status).toBe('out_for_delivery');
    expect(selectedRow.rider_id).toBe(riderA.id);
    expect(selectedRow.batch_id).toBeNull();
    expect(selectedRow.batch_index).toBeNull();
    expect(selectedRow.rider_earning).toBe(75);
    expect(otherRow.order_status).toBe('ready');
    expect(otherRow.rider_id).toBe(riderB.id);
    expect(otherRow.batch_id).toBeNull();
    expect(otherRow.batch_index).toBeNull();
    expect(otherRow.rider_earning).toBe(46);
    expect(await getBatchRow(batchId)).toBeNull();
  });

  it('normalizes a malformed batch with duplicate stop indices on dispatch', async () => {
    await signInAdmin();
    const rider = await newRider();
    const first = await newOrder({ riderId: rider.id, distanceKm: 3, riderPeakPay: 10 });
    const second = await newOrder({ riderId: rider.id, distanceKm: 5, riderPeakPay: 15 });
    const batchId = await createBatch(rider.id, [first.id, second.id]);
    await attachToBatch(first.id, batchId, 1);
    await attachToBatch(second.id, batchId, 1);
    await seedPickupCode(first.id, STOP1_CODE);

    const result = await dispatchOrder(first.id);
    expect(result.success, result.success ? '' : result.error).toBe(true);

    for (const orderId of [first.id, second.id]) {
      const row = await getOrder(orderId);
      expect(row.batch_id).toBeNull();
      expect(row.batch_index).toBeNull();
    }
    expect((await getOrder(first.id)).order_status).toBe('out_for_delivery');
    expect((await getOrder(second.id)).order_status).toBe('ready');
    expect(await getBatchRow(batchId)).toBeNull();
  });

  it('orphan stop-2 metadata dispatches normally and delivers without a missing stop-1 sibling deadlock', async () => {
    await signInAdmin();
    const rider = await newRider();
    const stop2 = await newOrder({
      riderId: rider.id,
      distanceKm: 3,
      riderPeakPay: 10,
      lat: resto().lat + 0.009,
      lng: resto().lng,
    });
    const staleBatchId = await createBatch(rider.id, [randomUUID()]);
    await attachToBatch(stop2.id, staleBatchId, 2);
    await seedPickupCode(stop2.id, STOP2_CODE);
    const token = await mintRiderToken(rider);

    const result = await dispatchOrder(stop2.id);
    expect(result.success, result.success ? '' : result.error).toBe(true);

    const dispatched = await getOrder(stop2.id);
    expect(dispatched.order_status).toBe('out_for_delivery');
    expect(dispatched.batch_id).toBeNull();
    expect(dispatched.batch_index).toBeNull();
    expect(await getBatchRow(staleBatchId)).toBeNull();

    await setRiderAt(rider.id, dispatched.lat as number, dispatched.lng as number);
    const delivered = await markOrderAsDeliveredRider(token, stop2.id, rider.id);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
    expect((await getOrder(stop2.id)).order_status).toBe('delivered');
  });

  it('stop 2 dispatched first then stop 1 cancelled through cleanup still delivers stop 2', async () => {
    await signInAdmin();
    const { rider, stop1, stop2, batchId, token } = await setupBatchedPair();

    const dispatchStop2 = await dispatchOrder(stop2.id);
    expect(dispatchStop2.success, dispatchStop2.success ? '' : dispatchStop2.error).toBe(true);
    const afterDispatch2 = await getOrder(stop2.id);
    expect(afterDispatch2.order_status).toBe('out_for_delivery');
    expect(afterDispatch2.batch_id).toBe(batchId);
    expect(afterDispatch2.batch_index).toBe(2);
    expect((await getOrder(stop1.id)).batch_id).toBe(batchId);

    const cancelStop1 = await cancelOrderByOwner(stop1.id, 'Kitchen closed stop 1');
    expect(cancelStop1.success, cancelStop1.success ? '' : cancelStop1.error).toBe(true);
    expect(await getBatchRow(batchId)).toBeNull();
    const survivor = await getOrder(stop2.id);
    expect(survivor.batch_id).toBeNull();
    expect(survivor.batch_index).toBeNull();
    expect(survivor.order_status).toBe('out_for_delivery');

    await setRiderAt(rider.id, survivor.lat as number, survivor.lng as number);
    const delivered = await markOrderAsDeliveredRider(token, stop2.id, rider.id);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
    expect((await getOrder(stop2.id)).order_status).toBe('delivered');
  });

  it('legacy stale stop-2 membership still delivers when the stop-1 sibling is cancelled or missing', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const stop2 = await newOrder({
      orderStatus: 'out_for_delivery',
      riderId: rider.id,
      pickupOtpVerifiedAt: new Date().toISOString(),
      distanceKm: 3,
      lat: resto().lat + 0.009,
      lng: resto().lng,
    });
    const batchId = await createBatch(rider.id, [stop2.id]);
    await attachToBatch(stop2.id, batchId, 2);
    await setRiderAt(rider.id, resto().lat + 0.009, resto().lng);

    const deliveredMissing = await markOrderAsDeliveredRider(token, stop2.id, rider.id);
    expect(deliveredMissing.success, deliveredMissing.success ? '' : deliveredMissing.error).toBe(true);
    expect((await getOrder(stop2.id)).order_status).toBe('delivered');

    const stop2b = await newOrder({
      orderStatus: 'out_for_delivery',
      riderId: rider.id,
      pickupOtpVerifiedAt: new Date().toISOString(),
      distanceKm: 3,
      lat: resto().lat + 0.009,
      lng: resto().lng,
    });
    const stop1b = await newOrder({
      orderStatus: 'cancelled',
      riderId: rider.id,
      lat: resto().lat + 0.004,
      lng: resto().lng,
    });
    const batchIdB = await createBatch(rider.id, [stop1b.id, stop2b.id]);
    await attachToBatch(stop1b.id, batchIdB, 1);
    await attachToBatch(stop2b.id, batchIdB, 2);
    await setRiderAt(rider.id, resto().lat + 0.009, resto().lng);
    const deliveredCancelled = await markOrderAsDeliveredRider(token, stop2b.id, rider.id);
    expect(deliveredCancelled.success, deliveredCancelled.success ? '' : deliveredCancelled.error).toBe(true);
    expect((await getOrder(stop2b.id)).order_status).toBe('delivered');
  });

  it('dashboard reads, polling, snapshots, and recommendation reads never mutate invalid pre-pickup metadata', async () => {
    await signInAdmin();
    const rider = await newRider();
    const active = await newOrder({
      riderId: rider.id,
      distanceKm: 5,
      riderPeakPay: 15,
      riderEarning: 35,
      riderBasePay: 20,
      riderReturnPay: 0,
    });
    const cancelledSibling = await newOrder({
      orderStatus: 'cancelled',
      riderId: rider.id,
      distanceKm: 3,
      riderPeakPay: 10,
      riderEarning: 46,
      riderBasePay: 36,
      riderReturnPay: 0,
    });
    const batchId = await createBatch(rider.id, [active.id, cancelledSibling.id]);
    await attachToBatch(active.id, batchId, 1);
    await attachToBatch(cancelledSibling.id, batchId, 2);
    await setRiderAt(rider.id, resto().lat, resto().lng);
    const token = await mintRiderToken(rider);

    const beforeActive = await getOrder(active.id);
    const beforeSibling = await getOrder(cancelledSibling.id);
    const beforeBatch = await getBatchRow(batchId);

    const polling = await fetchActiveOrders(rider.id);
    expect(polling.map((row) => String(row.id))).toEqual([active.id]);
    const dashboard = await getRiderDashboardData(token, rider.id);
    expect(dashboard.success).toBe(true);
    const offers = await getOffersForRider(token);
    expect(offers.success).toBe(true);
    const ownerOrders = await getOrdersForOwner();
    expect(ownerOrders.success).toBe(true);
    const ownerSnapshot = await getOwnerDashboardSnapshot();
    expect(ownerSnapshot.success).toBe(true);

    expect(await getOrder(active.id)).toEqual(beforeActive);
    expect(await getOrder(cancelledSibling.id)).toEqual(beforeSibling);
    expect(await getBatchRow(batchId)).toEqual(beforeBatch);
  });

  it('preserves a valid partial pickup batch untouched and leaves the second parcel collectable', async () => {
    const { rider, stop1, stop2, batchId, token } = await setupBatchedPair();
    const verifyStop1 = await verifyRiderPickupCode(token, stop1.id, rider.id, STOP1_CODE);
    expect(verifyStop1.success, verifyStop1.success ? '' : verifyStop1.error).toBe(true);

    const afterStop1 = await getOrder(stop1.id);
    const siblingAfter = await getOrder(stop2.id);
    expect(afterStop1.order_status).toBe('out_for_delivery');
    expect(afterStop1.batch_id).toBe(batchId);
    expect(afterStop1.batch_index).toBe(1);
    // Batched frozen payouts untouched by legacy normalization.
    expect(afterStop1.rider_earning).toBe(35);
    expect(afterStop1.duration_seconds).toBe(900);
    expect(siblingAfter.order_status).toBe('ready');
    expect(siblingAfter.batch_id).toBe(batchId);
    expect(siblingAfter.batch_index).toBe(2);
    expect(siblingAfter.rider_earning).toBe(40);
    expect(await getBatchRow(batchId)).not.toBeNull();

    const verifyStop2 = await verifyRiderPickupCode(token, stop2.id, rider.id, STOP2_CODE);
    expect(verifyStop2.success, verifyStop2.success ? '' : verifyStop2.error).toBe(true);
    const finalStop2 = await getOrder(stop2.id);
    expect(finalStop2.order_status).toBe('out_for_delivery');
    expect(finalStop2.batch_id).toBe(batchId);
    expect(finalStop2.batch_index).toBe(2);
    expect(finalStop2.rider_started_at).toBe(afterStop1.rider_started_at);
  });

  it('protects a batch containing an uncertain pickup-verified member from normalization on sibling dispatch', async () => {
    await signInAdmin();
    const rider = await newRider();
    const selected = await newOrder({ riderId: rider.id, distanceKm: 5, riderPeakPay: 15 });
    const uncertain = await newOrder({
      riderId: rider.id,
      distanceKm: 3,
      riderPeakPay: 10,
      pickupOtpVerifiedAt: new Date().toISOString(),
    });
    const batchId = await createBatch(rider.id, [selected.id, uncertain.id]);
    await attachToBatch(selected.id, batchId, 1);
    await attachToBatch(uncertain.id, batchId, 2);
    await seedPickupCode(selected.id, STOP1_CODE);

    const result = await dispatchOrder(selected.id);
    expect(result.success, result.success ? '' : result.error).toBe(true);

    const selectedRow = await getOrder(selected.id);
    const uncertainRow = await getOrder(uncertain.id);
    expect(selectedRow.order_status).toBe('out_for_delivery');
    expect(selectedRow.batch_id).toBe(batchId);
    expect(selectedRow.batch_index).toBe(1);
    expect(uncertainRow.order_status).toBe('ready');
    expect(uncertainRow.batch_id).toBe(batchId);
    expect(uncertainRow.batch_index).toBe(2);
    expect(await getBatchRow(batchId)).not.toBeNull();
  });

  it('acceptance self-check normalizes stale orphan active batch metadata and creates a new valid batch', async () => {
    const rider = await newRider();
    const r = resto();
    const active = await newOrder({
      riderId: rider.id,
      lat: r.lat + 0.009,
      lng: r.lng,
      distanceKm: 1.2,
      durationSeconds: 300,
      riderPeakPay: 5,
      riderBasePay: 20,
      riderReturnPay: 0,
      riderEarning: 25,
      prepDeadline: futureIso(30),
      etaMinutes: 35,
      createdAt: pastIso(20),
      acceptedAt: pastIso(18),
      riderAcceptedAt: pastIso(18),
      etaLastUpdated: pastIso(17),
      foodReadyAt: pastIso(1),
    });
    const candidate = await newOrder({
      riderId: null,
      lat: r.lat + 0.004,
      lng: r.lng,
      distanceKm: 0.6,
      durationSeconds: 180,
      riderPeakPay: 7,
      prepDeadline: futureIso(45),
      etaMinutes: 40,
      createdAt: pastIso(10),
      foodReadyAt: pastIso(1),
    });
    await setRiderAt(rider.id, r.lat, r.lng);
    const token = await mintRiderToken(rider);

    const offerRes = await getOffersForRider(token);
    expect(offerRes.success).toBe(true);
    const offer = offerRes.secondOrderOffer;
    expect(offer).not.toBeNull();
    expect(offer!.activeOrderId).toBe(active.id);
    expect(offer!.candidateOrderId).toBe(candidate.id);

    const staleBatchId = await createBatch(rider.id, [randomUUID()]);
    await attachToBatch(active.id, staleBatchId, 1);

    const accepted = await acceptSecondOrderOffer(token, rider.id, offer!);
    expect(accepted.success, accepted.success ? '' : accepted.error).toBe(true);

    const activeAfter = await getOrder(active.id);
    const candidateAfter = await getOrder(candidate.id);
    expect(await getBatchRow(staleBatchId)).toBeNull();
    expect(activeAfter.batch_id).toBeTruthy();
    expect(activeAfter.batch_id).not.toBe(staleBatchId);
    expect(activeAfter.batch_id).toBe(candidateAfter.batch_id);
    expect(candidateAfter.rider_id).toBe(rider.id);
    expect(new Set([activeAfter.batch_index, candidateAfter.batch_index])).toEqual(new Set([1, 2]));
  });

  it('refuses invalid-batch normalization with no mixed values when survivor solo metrics are incomplete', async () => {
    await signInAdmin();
    const rider = await newRider();
    const order = await newOrder({
      riderId: rider.id,
      distanceKm: 5,
      riderPeakPay: 15,
      riderEarning: 35,
      riderBasePay: 20,
      riderReturnPay: 0,
      durationSeconds: 900,
      etaMinutes: 20,
      lat: null,
      lng: null,
    });
    const staleBatchId = await createBatch(rider.id, [randomUUID()]);
    await attachToBatch(order.id, staleBatchId, 1);
    await seedPickupCode(order.id, STOP1_CODE);
    const before = await getOrder(order.id);

    const result = await dispatchOrder(order.id);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/incomplete/i);

    expect(await getOrder(order.id)).toEqual(before);
    expect(await getBatchRow(staleBatchId)).not.toBeNull();

    const rider2 = await newRider();
    const order2 = await newOrder({
      riderId: rider2.id,
      distanceKm: 3,
      riderPeakPay: 10,
      riderEarning: 40,
      riderBasePay: 20,
      riderReturnPay: 10,
      durationSeconds: 900,
      etaMinutes: 20,
    });
    const staleBatch2 = await createBatch(rider2.id, [randomUUID()]);
    await attachToBatch(order2.id, staleBatch2, 1);
    const payload = await soloMetricsForInvalidPrePickupBatch(staleBatch2);
    expect(payload).not.toBeNull();
    const survivor = { ...payload!.survivors[0] } as Partial<typeof payload.survivors[number]>;
    delete survivor.duration_seconds;
    const partialPayload = { ...payload!, survivors: [survivor] };
    const before2 = await getOrder(order2.id);

    const rpc = await supabaseAdmin.rpc('dispatch_order_pickup_v2', {
      p_order_id: order2.id,
      p_dispatched_by: 'owner',
      p_solo_metrics: partialPayload,
    });
    expect(rpc.error).toBeNull();
    const rows = (Array.isArray(rpc.data) ? rpc.data : [rpc.data]) as Array<Record<string, unknown>>;
    expect(rows[0]).toMatchObject({ dispatched: false, reason: 'invalid_payout' });
    expect(await getOrder(order2.id)).toEqual(before2);
    expect(await getBatchRow(staleBatch2)).not.toBeNull();
  });

  it('refuses normalization with stale_offer and no writes when payout config or survivor fields drift', async () => {
    const rider = await newRider();
    const order = await newOrder({
      riderId: rider.id,
      distanceKm: 3,
      riderPeakPay: 10,
      riderEarning: 40,
      riderBasePay: 20,
      riderReturnPay: 10,
      durationSeconds: 900,
      etaMinutes: 20,
    });
    const staleBatchId = await createBatch(rider.id, [randomUUID()]);
    await attachToBatch(order.id, staleBatchId, 1);
    const payload = await soloMetricsForInvalidPrePickupBatch(staleBatchId);
    expect(payload).not.toBeNull();
    const before = await getOrder(order.id);

    await setPayoutSettings({ return_pay_enabled: true, return_pay_per_km: 4 });
    const configDrift = await supabaseAdmin.rpc('dispatch_order_pickup_v2', {
      p_order_id: order.id,
      p_dispatched_by: 'owner',
      p_solo_metrics: payload,
    });
    expect(configDrift.error).toBeNull();
    const configRows = (Array.isArray(configDrift.data) ? configDrift.data : [configDrift.data]) as Array<Record<string, unknown>>;
    expect(configRows[0]).toMatchObject({ dispatched: false, reason: 'stale_offer' });
    expect(await getOrder(order.id)).toEqual(before);
    expect(await getBatchRow(staleBatchId)).not.toBeNull();

    await setBaselinePayoutSettings();
    const freshPayload = await soloMetricsForInvalidPrePickupBatch(staleBatchId);
    expect(freshPayload).not.toBeNull();
    await patchOrder(order.id, { eta_minutes: 33 });
    const afterMutation = await getOrder(order.id);
    const fieldDrift = await supabaseAdmin.rpc('dispatch_order_pickup_v2', {
      p_order_id: order.id,
      p_dispatched_by: 'owner',
      p_solo_metrics: freshPayload,
    });
    expect(fieldDrift.error).toBeNull();
    const fieldRows = (Array.isArray(fieldDrift.data) ? fieldDrift.data : [fieldDrift.data]) as Array<Record<string, unknown>>;
    expect(fieldRows[0]).toMatchObject({ dispatched: false, reason: 'stale_offer' });
    expect(await getOrder(order.id)).toEqual(afterMutation);
    expect(await getBatchRow(staleBatchId)).not.toBeNull();
  });

  it('normalization restores complete solo earning/base/return/peak plus duration and ETA under return pay', async () => {
    await signInAdmin();
    await setPayoutSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    const rider = await newRider();
    const order = await newOrder({
      riderId: rider.id,
      distanceKm: 3,
      riderPeakPay: 10,
      riderEarning: 99,
      riderBasePay: 50,
      riderReturnPay: 20,
      durationSeconds: 900,
      etaMinutes: 20,
    });
    const staleBatchId = await createBatch(rider.id, [randomUUID()]);
    await attachToBatch(order.id, staleBatchId, 1);
    await seedPickupCode(order.id, STOP1_CODE);

    const result = await dispatchOrder(order.id);
    expect(result.success, result.success ? '' : result.error).toBe(true);

    const row = await getOrder(order.id);
    expect(row.order_status).toBe('out_for_delivery');
    expect(row.batch_id).toBeNull();
    expect(row.batch_index).toBeNull();
    expect(row.rider_base_pay).toBe(36);
    expect(row.rider_return_pay).toBe(9);
    expect(row.rider_peak_pay).toBe(10);
    expect(row.rider_earning).toBe(55);
    expect(row.duration_seconds).toBe(420);
    expect(row.eta_minutes).toBe(7);
    expect(await getBatchRow(staleBatchId)).toBeNull();
  });

  it('generates a second-order offer with pre-existing stale invalid active and candidate batch metadata without mutating on read', async () => {
    const rider = await newRider();
    const r = resto();
    const active = await newOrder({
      riderId: rider.id,
      lat: r.lat + 0.009,
      lng: r.lng,
      distanceKm: 1.2,
      durationSeconds: 300,
      riderPeakPay: 5,
      riderBasePay: 20,
      riderReturnPay: 0,
      riderEarning: 25,
      prepDeadline: futureIso(30),
      etaMinutes: 35,
      createdAt: pastIso(20),
      acceptedAt: pastIso(18),
      riderAcceptedAt: pastIso(18),
      etaLastUpdated: pastIso(17),
      foodReadyAt: pastIso(1),
    });
    const candidate = await newOrder({
      riderId: null,
      lat: r.lat + 0.004,
      lng: r.lng,
      distanceKm: 0.6,
      durationSeconds: 180,
      riderPeakPay: 7,
      prepDeadline: futureIso(45),
      etaMinutes: 40,
      createdAt: pastIso(10),
      foodReadyAt: pastIso(1),
    });
    const staleActiveBatchId = await createBatch(rider.id, [randomUUID()]);
    await attachToBatch(active.id, staleActiveBatchId, 1);
    // Candidate stale membership: the assignment trigger requires a rider on
    // insert, so seed it assigned then clear the rider while batch metadata
    // stays behind (the stale shape this guard is meant to recover from).
    await patchOrder(candidate.id, { rider_id: rider.id });
    const staleCandidateBatchId = await createBatch(rider.id, [candidate.id]);
    await attachToBatch(candidate.id, staleCandidateBatchId, 1);
    await patchOrder(candidate.id, { rider_id: null });
    await setRiderAt(rider.id, r.lat, r.lng);
    const token = await mintRiderToken(rider);

    const beforeActive = await getOrder(active.id);
    const beforeCandidate = await getOrder(candidate.id);
    const beforeActiveBatch = await getBatchRow(staleActiveBatchId);
    const beforeCandidateBatch = await getBatchRow(staleCandidateBatchId);

    const offerRes = await getOffersForRider(token);
    expect(offerRes.success, offerRes.success ? '' : offerRes.error).toBe(true);
    const offer = offerRes.secondOrderOffer;
    expect(offer).not.toBeNull();
    expect(offer!.activeOrderId).toBe(active.id);
    expect(offer!.candidateOrderId).toBe(candidate.id);

    expect(await getOrder(active.id)).toEqual(beforeActive);
    expect(await getOrder(candidate.id)).toEqual(beforeCandidate);
    expect(await getBatchRow(staleActiveBatchId)).toEqual(beforeActiveBatch);
    expect(await getBatchRow(staleCandidateBatchId)).toEqual(beforeCandidateBatch);

    const accepted = await acceptSecondOrderOffer(token, rider.id, offer!);
    expect(accepted.success, accepted.success ? '' : accepted.error).toBe(true);

    const activeAfter = await getOrder(active.id);
    const candidateAfter = await getOrder(candidate.id);
    expect(await getBatchRow(staleActiveBatchId)).toBeNull();
    expect(await getBatchRow(staleCandidateBatchId)).toBeNull();
    expect(activeAfter.batch_id).toBeTruthy();
    expect(activeAfter.batch_id).not.toBe(staleActiveBatchId);
    expect(activeAfter.batch_id).not.toBe(staleCandidateBatchId);
    expect(activeAfter.batch_id).toBe(candidateAfter.batch_id);
    expect(candidateAfter.rider_id).toBe(rider.id);
    expect(new Set([activeAfter.batch_index, candidateAfter.batch_index])).toEqual(new Set([1, 2]));
  });
});

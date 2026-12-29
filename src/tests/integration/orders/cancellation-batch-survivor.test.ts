import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/license', () => ({
  getLicenseState: vi.fn(async () => 'active'),
}));

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
}));

const razorpayMocks = vi.hoisted(() => ({
  getRazorpayClient: vi.fn(),
}));

vi.mock('@/lib/razorpay', () => ({
  getRazorpayClient: razorpayMocks.getRazorpayClient,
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

import { cancelOrder } from '@/app/actions/orderActions';
import { updateOrderStatus } from '@/app/actions/adminActions';
import { cancelOrderByOwner } from '@/app/actions/ownerOrderCancelActions';
import { confirmFoodReturn, dispatchOrder, ownerConfirmDelivery } from '@/app/actions/ownerActions';
import {
  acceptSecondOrderOffer,
  getOffersForRider,
  markOrderAsDeliveredRider,
  verifyRiderPickupCode,
} from '@/app/actions/riderActions.server';
import { getOrderReturnOtp, verifyReturnHandbackOtp } from '@/app/actions/returnOtpActions';
import { fetchActiveOrders } from '@/lib/riderDashboardRead';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { encryptPickupOtp, hashPickupOtp } from '@/lib/pickupOtp';
import { resetRateLimits } from '@/lib/rateLimit';
import { getRestoCoordinates } from '@/lib/validation';
import { mintAdminToken, mintRiderToken, signCustomerSession } from '../support/auth';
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

const TAG = `IT-CANCEL-SURVIVOR-${uniqueSuffix()}`;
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

function pastIso(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

function futureIso(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

function sameInstant(actual: string | null, expected: string | null): boolean {
  if (actual == null || expected == null) return actual === expected;
  return Date.parse(actual) === Date.parse(expected);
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

async function newOrder(
  overrides: Partial<SeedOrderInput> = {},
): Promise<{ id: string; phone: string }> {
  const phone = uniquePhone('79');
  phones.push(phone);
  const r = resto();
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'ready',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    totalAmount: 240,
    deliveryFee: 40,
    restaurantId: await resolveRestaurantId(),
    distanceKm: 3,
    durationSeconds: 900,
    lat: r.lat + 0.004,
    lng: r.lng,
    prepDeadline: futureIso(30),
    etaMinutes: 20,
    createdAt: pastIso(20),
    foodReadyAt: pastIso(2),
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
  });
  if (error) throw new Error(`[integration] create batch: ${error.message}`);
  createdBatchIds.push(batchId);
  return batchId;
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

async function setRiderAt(riderId: string, lat: number, lng: number): Promise<void> {
  const { error } = await supabaseAdmin
    .from('riders')
    .update({
      current_location: { lat, lng },
      location_updated_at: new Date().toISOString(),
      is_online: true,
    })
    .eq('id', riderId);
  if (error) throw new Error(`[integration] set rider location: ${error.message}`);
}

async function setPayoutSettings(patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin
    .from('app_settings')
    .update({
      rider_base_flat_upto_2_km: 20,
      rider_base_per_km_above_2: 12,
      return_pay_per_km: 3,
      ...patch,
    })
    .eq('id', 'global');
  if (error) throw new Error(`[integration] update payout settings: ${error.message}`);
}

async function setBaselinePayoutSettings(): Promise<void> {
  await setPayoutSettings({
    return_pay_enabled: false,
    peak_pay_enabled: false,
    peak_pay_start: null,
    peak_pay_end: null,
    peak_pay_amount: 0,
  });
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function signInCustomer(phone: string, orderIds: string[]): Promise<void> {
  integrationRequest.setCookie(
    'customer_session',
    await signCustomerSession(phone, orderIds, true),
  );
}

async function riderTotals(
  riderId: string,
): Promise<{ deliveries: number; earnings: number }> {
  const { data, error } = await supabaseAdmin
    .from('riders')
    .select('total_deliveries, total_earnings')
    .eq('id', riderId)
    .single();
  if (error || !data) {
    throw new Error(`[integration] read rider totals: ${error?.message ?? 'no row'}`);
  }
  return {
    deliveries: Number((data as { total_deliveries: number | null }).total_deliveries ?? 0),
    earnings: Number((data as { total_earnings: number | null }).total_earnings ?? 0),
  };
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
  if (error) throw new Error(`[integration] read pickup code for ${orderId}: ${error.message}`);
  return data as { closed_at: string | null; closed_reason: string | null } | null;
}

async function getReturnRow(orderId: string): Promise<{
  id: string;
  rider_id: string | null;
  batch_id: string | null;
  status: string;
  return_leg_earning: number | null;
  handed_back_at: string | null;
  confirmed_by: string | null;
} | null> {
  const { data, error } = await supabaseAdmin
    .from('order_returns')
    .select('id, rider_id, batch_id, status, return_leg_earning, handed_back_at, confirmed_by')
    .eq('order_id', orderId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read return row for ${orderId}: ${error.message}`);
  return data as {
    id: string;
    rider_id: string | null;
    batch_id: string | null;
    status: string;
    return_leg_earning: number | null;
    handed_back_at: string | null;
    confirmed_by: string | null;
  } | null;
}

async function getReturnOtpRow(orderId: string): Promise<{ order_id: string } | null> {
  const { data, error } = await supabaseAdmin
    .from('order_return_otps')
    .select('order_id')
    .eq('order_id', orderId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read return otp for ${orderId}: ${error.message}`);
  return data as { order_id: string } | null;
}

async function countBatchesForRider(riderId: string): Promise<number> {
  const { count, error } = await supabaseAdmin
    .from('batches')
    .select('id', { count: 'exact', head: true })
    .eq('rider_id', riderId);
  if (error) throw new Error(`[integration] count batches: ${error.message}`);
  return count ?? 0;
}

async function ensureReturnOtpAdmin(orderId: string): Promise<string> {
  await signInAdmin();
  const res = await getOrderReturnOtp(orderId);
  expect(res.success, res.success ? '' : res.error).toBe(true);
  const otp = res.data?.otp ?? '';
  expect(otp).toMatch(/^\d{4,10}$/);
  return otp;
}

interface BatchedPairOptions {
  collectedIndex?: 1 | 2 | 'both';
  stop1Overrides?: Partial<SeedOrderInput>;
  stop2Overrides?: Partial<SeedOrderInput>;
}

async function setupBatchedPair(options: BatchedPairOptions = {}) {
  const rider = await newRider();
  const token = await mintRiderToken(rider);
  const r = resto();

  const stop1Base: Partial<SeedOrderInput> = {
    customerName: `${TAG}-STOP1-${uniqueSuffix()}`,
    orderStatus: 'ready',
    riderId: rider.id,
    acceptedAt: pastIso(18),
    riderAcceptedAt: pastIso(18),
    prepDeadline: futureIso(24),
    foodReadyAt: pastIso(9),
    etaMinutes: 20,
    durationSeconds: 900,
    distanceKm: 5,
    riderEarning: 35,
    riderBasePay: 20,
    riderReturnPay: 0,
    riderPeakPay: 15,
    lat: r.lat + 0.004,
    lng: r.lng,
  };
  const stop2Base: Partial<SeedOrderInput> = {
    customerName: `${TAG}-STOP2-${uniqueSuffix()}`,
    orderStatus: 'ready',
    riderId: rider.id,
    acceptedAt: pastIso(17),
    riderAcceptedAt: pastIso(17),
    prepDeadline: futureIso(25),
    foodReadyAt: pastIso(8),
    etaMinutes: 22,
    durationSeconds: 840,
    distanceKm: 3,
    riderEarning: 40,
    riderBasePay: 20,
    riderReturnPay: 10,
    riderPeakPay: 10,
    lat: r.lat + 0.009,
    lng: r.lng,
  };
  const stop1 = await newOrder({ ...stop1Base, ...options.stop1Overrides });
  const stop2 = await newOrder({ ...stop2Base, ...options.stop2Overrides });

  const batchId = await createBatch(rider.id, [stop1.id, stop2.id]);
  await patchOrder(stop1.id, {
    rider_phone: rider.phone,
    batch_id: batchId,
    batch_index: 1,
  });
  await patchOrder(stop2.id, {
    rider_phone: rider.phone,
    batch_id: batchId,
    batch_index: 2,
  });
  await seedPickupCode(stop1.id, STOP1_CODE);
  await seedPickupCode(stop2.id, STOP2_CODE);

  if (options.collectedIndex === 1 || options.collectedIndex === 'both') {
    const verify = await verifyRiderPickupCode(token, stop1.id, rider.id, STOP1_CODE);
    expect(verify.success, verify.success ? '' : verify.error).toBe(true);
  }
  if (options.collectedIndex === 2 || options.collectedIndex === 'both') {
    const verify = await verifyRiderPickupCode(token, stop2.id, rider.id, STOP2_CODE);
    expect(verify.success, verify.success ? '' : verify.error).toBe(true);
  }

  return {
    rider,
    token,
    stop1Id: stop1.id,
    stop2Id: stop2.id,
    stop1Phone: stop1.phone,
    stop2Phone: stop2.phone,
    batchId,
  };
}

async function setupAutoPair() {
  const rider = await newRider();
  const token = await mintRiderToken(rider);
  const r = resto();

  const active = await newOrder({
    customerName: `${TAG}-AUTO-ACTIVE-${uniqueSuffix()}`,
    orderStatus: 'ready',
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
    customerName: `${TAG}-AUTO-CANDIDATE-${uniqueSuffix()}`,
    orderStatus: 'ready',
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
  return {
    rider,
    token,
    activeId: active.id,
    activePhone: active.phone,
    candidateId: candidate.id,
    candidatePhone: candidate.phone,
  };
}

describe('Ticket #214 batch-safe cancellation and survivor recovery against real DB', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
  }, 60_000);

  afterEach(async () => {
    integrationRequest.reset();
    resetRateLimits();
    clearTripRouteCaches();
    clearBatchMatrixCaches();
    await setBaselinePayoutSettings().catch(() => undefined);
    razorpayMocks.getRazorpayClient.mockReset();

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

  it('customer cancellation before pickup clears membership, restores the ready survivor solo with payout/ETA, and keeps it collectable', async () => {
    await setPayoutSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    const {
      rider,
      token,
      stop1Id,
      stop2Id,
      stop1Phone,
      batchId,
    } = await setupBatchedPair();

    // A wrong pickup code is a normal retry — never cancels the parcel or dissolves the batch.
    const wrongPickup = await verifyRiderPickupCode(token, stop1Id, rider.id, '0000');
    expect(wrongPickup.success).toBe(false);
    const afterWrong = await getOrder(stop1Id);
    expect(afterWrong.order_status).toBe('ready');
    expect(afterWrong.batch_id).toBe(batchId);
    expect(await getBatchRow(batchId)).not.toBeNull();

    await signInCustomer(stop1Phone, [stop1Id]);
    const cancel = await cancelOrder(stop1Id, 'Customer changed mind');
    expect(cancel.success, cancel.success ? '' : cancel.error).toBe(true);

    const cancelled = await getOrder(stop1Id);
    expect(cancelled.order_status).toBe('cancelled');
    expect(cancelled.batch_id).toBeNull();
    expect(cancelled.batch_index).toBeNull();

    await vi.waitFor(async () => {
      const pickup = await getPickupCodeRow(stop1Id);
      expect(pickup?.closed_at).toBeTruthy();
      expect(pickup?.closed_reason).toBe('cancelled');
    });

    // Survivor stop 2: solo base round(3*12)=36 + return round(3*3)=9 + frozen peak 10 = 55;
    // route duration 420s => ETA ceil(420/60)=7 min.
    const survivor = await getOrder(stop2Id);
    expect(survivor.order_status).toBe('ready');
    expect(survivor.rider_id).toBe(rider.id);
    expect(survivor.pickup_otp_verified_at).toBeNull();
    expect(survivor.batch_id).toBeNull();
    expect(survivor.batch_index).toBeNull();
    expect(survivor.rider_base_pay).toBe(36);
    expect(survivor.rider_return_pay).toBe(9);
    expect(survivor.rider_peak_pay).toBe(10);
    expect(survivor.rider_earning).toBe(55);
    expect(survivor.duration_seconds).toBe(420);
    expect(survivor.eta_minutes).toBe(7);
    expect(await getBatchRow(batchId)).toBeNull();

    const survivorPickup = await getPickupCodeRow(stop2Id);
    expect(survivorPickup?.closed_at).toBeNull();

    const active = await fetchActiveOrders(rider.id);
    expect(active.map((row) => String(row.id))).toEqual([stop2Id]);
    expect((active[0] as Record<string, unknown>).batch_id ?? null).toBeNull();

    // Survivor pickup code remains collectable as a solo trip.
    const verifySurvivor = await verifyRiderPickupCode(token, stop2Id, rider.id, STOP2_CODE);
    expect(verifySurvivor.success, verifySurvivor.success ? '' : verifySurvivor.error).toBe(true);
    const collected = await getOrder(stop2Id);
    expect(collected.order_status).toBe('out_for_delivery');
    expect(collected.pickup_otp_verified_at).toBeTruthy();
    expect(collected.batch_id).toBeNull();
    expect(collected.batch_index).toBeNull();
  });

  it('owner cancellation before pickup restores the surviving stop solo without cancel or return accounting, and the survivor pickup code still verifies', async () => {
    const { rider, token, stop1Id, stop2Id, batchId } = await setupBatchedPair();
    await signInAdmin();
    const cancel = await cancelOrderByOwner(stop2Id, 'Kitchen closed');
    expect(cancel.success, cancel.success ? '' : cancel.error).toBe(true);

    const cancelled = await getOrder(stop2Id);
    expect(cancelled.order_status).toBe('cancelled');
    expect(cancelled.cancelled_by).toBe('owner');
    expect(cancelled.batch_id).toBeNull();
    expect(cancelled.batch_index).toBeNull();
    expect(await getReturnRow(stop2Id)).toBeNull();
    expect(await getReturnOtpRow(stop2Id)).toBeNull();

    // Survivor stop 1: solo base round(5*12)=60 + return off + frozen peak 15 = 75.
    const survivor = await getOrder(stop1Id);
    expect(survivor.order_status).toBe('ready');
    expect(survivor.rider_id).toBe(rider.id);
    expect(survivor.batch_id).toBeNull();
    expect(survivor.batch_index).toBeNull();
    expect(survivor.rider_base_pay).toBe(60);
    expect(survivor.rider_return_pay).toBe(0);
    expect(survivor.rider_peak_pay).toBe(15);
    expect(survivor.rider_earning).toBe(75);
    expect(survivor.duration_seconds).toBe(420);
    expect(survivor.eta_minutes).toBe(7);
    expect(await getBatchRow(batchId)).toBeNull();
    expect((await getPickupCodeRow(stop1Id))?.closed_at).toBeNull();

    const verifySurvivor = await verifyRiderPickupCode(token, stop1Id, rider.id, STOP1_CODE);
    expect(verifySurvivor.success, verifySurvivor.success ? '' : verifySurvivor.error).toBe(true);
    const collected = await getOrder(stop1Id);
    expect(collected.order_status).toBe('out_for_delivery');
    expect(collected.batch_id).toBeNull();
  });

  it('cancelling the uncollected sibling after partial pickup restores the collected stop-2 survivor solo, clears the stop-2 guard, and delivers once', async () => {
    const { rider, token, stop1Id, stop2Id, batchId } = await setupBatchedPair({
      collectedIndex: 2,
    });
    const collectedBefore = await getOrder(stop2Id);
    expect(collectedBefore.order_status).toBe('out_for_delivery');
    expect(collectedBefore.pickup_otp_verified_at).toBeTruthy();

    await signInAdmin();
    const cancel = await cancelOrderByOwner(stop1Id, 'Kitchen ran out');
    expect(cancel.success, cancel.success ? '' : cancel.error).toBe(true);

    const cancelled = await getOrder(stop1Id);
    expect(cancelled.order_status).toBe('cancelled');
    expect(cancelled.batch_id).toBeNull();
    expect(cancelled.batch_index).toBeNull();
    expect(await getBatchRow(batchId)).toBeNull();

    // Collected stop-2 survivor: solo base round(3*12)=36 + frozen peak 10 = 46.
    const survivor = await getOrder(stop2Id);
    expect(survivor.order_status).toBe('out_for_delivery');
    expect(survivor.rider_id).toBe(rider.id);
    expect(survivor.pickup_otp_verified_at).toBeTruthy();
    expect(sameInstant(survivor.pickup_otp_verified_at, collectedBefore.pickup_otp_verified_at)).toBe(
      true,
    );
    expect(survivor.batch_id).toBeNull();
    expect(survivor.batch_index).toBeNull();
    expect(survivor.rider_earning).toBe(46);
    expect(survivor.rider_base_pay).toBe(36);
    expect(survivor.rider_return_pay).toBe(0);
    expect(survivor.rider_peak_pay).toBe(10);
    expect(survivor.duration_seconds).toBe(420);
    expect(survivor.eta_minutes).toBe(7);

    const active = await fetchActiveOrders(rider.id);
    expect(active.map((row) => String(row.id))).toEqual([stop2Id]);
    expect((active[0] as Record<string, unknown>).batch_id ?? null).toBeNull();

    await setRiderAt(rider.id, survivor.lat!, survivor.lng!);
    const totalsBefore = await riderTotals(rider.id);
    const delivered = await markOrderAsDeliveredRider(token, stop2Id, rider.id);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
    const deliveredRow = await getOrder(stop2Id);
    expect(deliveredRow.order_status).toBe('delivered');
    expect(deliveredRow.rider_earning).toBe(46);

    const totalsAfter = await riderTotals(rider.id);
    expect(totalsAfter.deliveries).toBe(totalsBefore.deliveries + 1);
    expect(totalsAfter.earnings).toBe(totalsBefore.earnings + 46);

    // Repeat delivery and the cancelled sibling never credit a second time.
    const replay = await markOrderAsDeliveredRider(token, stop2Id, rider.id);
    expect(replay.success).toBe(true);
    const cancelledDelivery = await markOrderAsDeliveredRider(token, stop1Id, rider.id);
    expect(cancelledDelivery.success).toBe(false);
    expect(await riderTotals(rider.id)).toEqual(totalsAfter);
  });

  it('customer post-pickup cancellation of the collected parcel restores the ready survivor solo, preserves return row/OTP and cancelled base-only pay, and keeps handback usable', async () => {
    await setPayoutSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    const {
      rider,
      token,
      stop1Id,
      stop2Id,
      stop1Phone,
      batchId,
    } = await setupBatchedPair({ collectedIndex: 1 });
    const collectedBefore = await getOrder(stop1Id);
    expect(collectedBefore.order_status).toBe('out_for_delivery');
    const totalsBefore = await riderTotals(rider.id);

    await signInCustomer(stop1Phone, [stop1Id]);
    const cancel = await cancelOrder(stop1Id, 'Customer unreachable at gate');
    expect(cancel.success, cancel.success ? '' : cancel.error).toBe(true);

    // Cancelled collected order: base-only pay (stored base 20), no return/peak pay,
    // return row keeps its historical batch id and base return-leg earning (5 km => 60).
    const cancelled = await getOrder(stop1Id);
    expect(cancelled.order_status).toBe('cancelled');
    expect(cancelled.cancelled_by).toBe('customer');
    expect(cancelled.cancellation_stage).toBe(3);
    expect(cancelled.batch_id).toBeNull();
    expect(cancelled.batch_index).toBeNull();
    expect(cancelled.rider_base_pay).toBe(20);
    expect(cancelled.rider_return_pay).toBe(0);
    expect(cancelled.rider_peak_pay).toBe(0);
    expect(cancelled.rider_earning).toBe(20);
    expect(await riderTotals(rider.id)).toEqual(totalsBefore);

    const returnRow = await getReturnRow(stop1Id);
    expect(returnRow).not.toBeNull();
    expect(returnRow?.rider_id).toBe(rider.id);
    expect(returnRow?.batch_id).toBe(batchId);
    expect(returnRow?.status).toBe('pending');
    expect(Number(returnRow?.return_leg_earning)).toBe(60);
    expect(await getReturnOtpRow(stop1Id)).not.toBeNull();

    // Survivor stop 2: solo base 36 + return 9 + frozen peak 10 = 55, batch cleared.
    const survivor = await getOrder(stop2Id);
    expect(survivor.order_status).toBe('ready');
    expect(survivor.rider_id).toBe(rider.id);
    expect(survivor.batch_id).toBeNull();
    expect(survivor.batch_index).toBeNull();
    expect(survivor.rider_earning).toBe(55);
    expect(survivor.rider_base_pay).toBe(36);
    expect(survivor.rider_return_pay).toBe(9);
    expect(survivor.rider_peak_pay).toBe(10);
    expect(survivor.duration_seconds).toBe(420);
    expect(survivor.eta_minutes).toBe(7);
    expect(await getBatchRow(batchId)).toBeNull();

    // Existing post-pickup return-OTP flow still works after separation.
    const otp = await ensureReturnOtpAdmin(stop1Id);
    const handback = await verifyReturnHandbackOtp(token, stop1Id, otp);
    expect(handback.success, handback.success ? '' : handback.error).toBe(true);
    const returnedRow = await getReturnRow(stop1Id);
    expect(returnedRow?.status).toBe('returned');
    expect(returnedRow?.confirmed_by).toBe('rider');
    expect(returnedRow?.handed_back_at).toBeTruthy();
    expect(Number(returnedRow?.return_leg_earning)).toBe(60);
    expect(returnedRow?.batch_id).toBe(batchId);

    const cancelledAfterReturn = await getOrder(stop1Id);
    expect(cancelledAfterReturn).toEqual(cancelled);
    expect(await riderTotals(rider.id)).toEqual(totalsBefore);

    // Survivor remains collectable and deliverable; cancellation/return never credited the rider.
    const verifySurvivor = await verifyRiderPickupCode(token, stop2Id, rider.id, STOP2_CODE);
    expect(verifySurvivor.success, verifySurvivor.success ? '' : verifySurvivor.error).toBe(true);
    await setRiderAt(rider.id, survivor.lat!, survivor.lng!);
    const delivered = await markOrderAsDeliveredRider(token, stop2Id, rider.id);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
    const totalsAfter = await riderTotals(rider.id);
    expect(totalsAfter.deliveries).toBe(totalsBefore.deliveries + 1);
    expect(totalsAfter.earnings).toBe(totalsBefore.earnings + 55);
    expect((await getOrder(stop2Id)).rider_earning).toBe(55);
  });

  it('admin post-pickup cancellation of one collected parcel restores the collected sibling solo and preserves cancelled accounting through return confirmation', async () => {
    await setPayoutSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    const { rider, token, stop1Id, stop2Id, batchId } = await setupBatchedPair({
      collectedIndex: 'both',
    });
    const stop1Before = await getOrder(stop1Id);
    const stop2Before = await getOrder(stop2Id);
    expect(stop1Before.order_status).toBe('out_for_delivery');
    expect(stop2Before.order_status).toBe('out_for_delivery');

    await signInAdmin();
    const totalsBefore = await riderTotals(rider.id);
    const cancel = await updateOrderStatus(stop2Id, 'cancelled', 'Customer unreachable at door');
    expect(cancel.success, cancel.success ? '' : cancel.error).toBe(true);
    expect(await riderTotals(rider.id)).toEqual(totalsBefore);

    const cancelled = await getOrder(stop2Id);
    expect(cancelled.order_status).toBe('cancelled');
    expect(cancelled.cancellation_stage).toBe(3);
    expect(cancelled.batch_id).toBeNull();
    expect(cancelled.batch_index).toBeNull();
    expect(cancelled.rider_base_pay).toBe(20);
    expect(cancelled.rider_return_pay).toBe(0);
    expect(cancelled.rider_peak_pay).toBe(0);
    expect(cancelled.rider_earning).toBe(20);

    const returnRow = await getReturnRow(stop2Id);
    expect(returnRow).not.toBeNull();
    expect(returnRow?.batch_id).toBe(batchId);
    expect(returnRow?.status).toBe('pending');
    expect(Number(returnRow?.return_leg_earning)).toBe(36);
    expect(await getReturnOtpRow(stop2Id)).not.toBeNull();

    // Collected stop-1 survivor: solo base 60 + return 15 + frozen peak 15 = 90.
    const survivor = await getOrder(stop1Id);
    expect(survivor.order_status).toBe('out_for_delivery');
    expect(survivor.rider_id).toBe(rider.id);
    expect(survivor.pickup_otp_verified_at).toBeTruthy();
    expect(survivor.batch_id).toBeNull();
    expect(survivor.batch_index).toBeNull();
    expect(survivor.rider_earning).toBe(90);
    expect(survivor.rider_base_pay).toBe(60);
    expect(survivor.rider_return_pay).toBe(15);
    expect(survivor.rider_peak_pay).toBe(15);
    expect(survivor.duration_seconds).toBe(420);
    expect(survivor.eta_minutes).toBe(7);
    expect(await getBatchRow(batchId)).toBeNull();

    // Existing owner handback confirmation flow still works and credits nothing.
    await signInAdmin();
    const confirmed = await confirmFoodReturn(stop2Id);
    expect(confirmed.success, confirmed.success ? '' : confirmed.error).toBe(true);
    const returnedRow = await getReturnRow(stop2Id);
    expect(returnedRow?.status).toBe('returned');
    expect(returnedRow?.confirmed_by).toBe('owner');
    expect(Number(returnedRow?.return_leg_earning)).toBe(36);
    expect(returnedRow?.batch_id).toBe(batchId);
    expect(await getOrder(stop2Id)).toEqual(cancelled);
    expect(await riderTotals(rider.id)).toEqual(totalsBefore);

    // Survivor delivers once; cancelled sibling cannot also be delivered.
    await setRiderAt(rider.id, survivor.lat!, survivor.lng!);
    const delivered = await markOrderAsDeliveredRider(token, stop1Id, rider.id);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
    const totalsAfter = await riderTotals(rider.id);
    expect(totalsAfter.deliveries).toBe(totalsBefore.deliveries + 1);
    expect(totalsAfter.earnings).toBe(totalsBefore.earnings + 90);

    const replay = await markOrderAsDeliveredRider(token, stop1Id, rider.id);
    expect(replay.success).toBe(true);
    const cancelledDelivery = await markOrderAsDeliveredRider(token, stop2Id, rider.id);
    expect(cancelledDelivery.success).toBe(false);
    expect(await getOrder(stop2Id)).toEqual(cancelled);
    expect(await getReturnRow(stop2Id)).toEqual(returnedRow);
    expect(await riderTotals(rider.id)).toEqual(totalsAfter);
  });

  it('admin stage-3 cancellation still refunds and creates the return + OTP when batch cleanup refuses', async () => {
    const paymentId = `pay_H1_${uniqueSuffix()}`;
    const provider = {
      payments: {
        fetch: vi.fn(async () => ({ amount: 24000, amount_refunded: 0, fee: 0 })),
        refund: vi.fn(async (_id: string, opts: { amount?: number }) => ({
          id: 'rfnd_h1',
          status: 'processed',
          amount: opts?.amount ?? 24000,
        })),
      },
    };
    razorpayMocks.getRazorpayClient.mockResolvedValue(provider as never);

    const { rider, stop1Id, stop2Id, batchId } = await setupBatchedPair({
      collectedIndex: 'both',
      stop2Overrides: {
        paymentMethod: 'online',
        paymentStatus: 'paid',
        razorpayPaymentId: paymentId,
        razorpayOrderId: `order_H1_${uniqueSuffix()}`,
        paidAt: pastIso(19),
      },
    });
    // Missing survivor coordinates make solo metrics unavailable, so the
    // cleanup RPC refuses while the cancellation update has already committed.
    await patchOrder(stop1Id, { lat: null, lng: null });

    await signInAdmin();
    const cancel = await updateOrderStatus(stop2Id, 'cancelled', 'Customer unreachable at door');
    expect(cancel.success, cancel.success ? '' : cancel.error).toBe(true);
    expect(cancel.warning).toMatch(/could not be released/i);

    const cancelled = await getOrder(stop2Id);
    expect(cancelled.order_status).toBe('cancelled');
    expect(cancelled.cancelled_by).toBe('admin');
    expect(cancelled.cancellation_stage).toBe(3);
    expect(cancelled.cancellation_refund_amount).toBeGreaterThan(0);
    expect(cancelled.payment_status).toBe('refunded');
    expect(cancelled.refund_status).toBe('refunded');
    expect(Number(cancelled.refunded_amount)).toBe(Number(cancelled.cancellation_refund_amount));
    expect(provider.payments.refund).toHaveBeenCalledTimes(1);
    expect(provider.payments.refund.mock.calls[0][0]).toBe(paymentId);

    const returnRow = await getReturnRow(stop2Id);
    expect(returnRow).not.toBeNull();
    expect(returnRow?.rider_id).toBe(rider.id);
    expect(returnRow?.batch_id).toBe(batchId);
    expect(returnRow?.status).toBe('pending');
    expect(await getReturnOtpRow(stop2Id)).not.toBeNull();

    // Cleanup refusal means membership is still present for manual follow-up.
    expect(await getBatchRow(batchId)).not.toBeNull();
    expect((await getOrder(stop1Id)).batch_id).toBe(batchId);

    const replay = await updateOrderStatus(stop2Id, 'cancelled', 'Retry');
    expect(replay.success).toBe(true);
    expect(provider.payments.refund).toHaveBeenCalledTimes(1);
  });

  it('keeps unreachable-customer owner override on the first delivery working while the second delivery is pending, then credits the remaining delivery once', async () => {
    const { rider, token, stop1Id, stop2Id, batchId } = await setupBatchedPair({
      collectedIndex: 'both',
      stop1Overrides: { withDeliveryCode: true },
    });
    const stop1Before = await getOrder(stop1Id);
    const stop2Before = await getOrder(stop2Id);
    expect(stop1Before.order_status).toBe('out_for_delivery');
    expect(stop2Before.order_status).toBe('out_for_delivery');
    expect(stop1Before.delivery_code_required).toBe(true);
    expect(stop1Before.batch_id).toBe(batchId);
    expect(stop2Before.batch_id).toBe(batchId);

    // Without the customer's handover code, the rider's first delivery cannot settle.
    await setRiderAt(rider.id, stop1Before.lat!, stop1Before.lng!);
    const blocked = await markOrderAsDeliveredRider(token, stop1Id, rider.id);
    expect(blocked.success).toBe(false);
    if (!blocked.success) expect(blocked.error).toMatch(/delivery code/i);
    expect((await getOrder(stop1Id)).order_status).toBe('out_for_delivery');
    expect(await getBatchRow(batchId)).not.toBeNull();

    // Existing recovery: owner overrides first delivery with an audited reason.
    await signInAdmin();
    const totalsBefore = await riderTotals(rider.id);
    const override = await ownerConfirmDelivery(stop1Id, 'Customer unreachable at delivery door');
    expect(override.success, override.success ? '' : override.error).toBe(true);

    const firstDelivered = await getOrder(stop1Id);
    expect(firstDelivered.order_status).toBe('delivered');
    expect(firstDelivered.delivered_at).toBeTruthy();
    expect(firstDelivered.delivery_override_reason).toBe('Customer unreachable at delivery door');
    expect(firstDelivered.delivery_override_by).toBe('owner');
    expect(firstDelivered.rider_earning).toBe(35);
    expect(firstDelivered.batch_id).toBe(batchId);

    const totalsAfterFirst = await riderTotals(rider.id);
    expect(totalsAfterFirst.deliveries).toBe(totalsBefore.deliveries + 1);
    expect(totalsAfterFirst.earnings).toBe(totalsBefore.earnings + 35);

    // Second delivery remains pending and deliverable with correct route/stop/earnings state.
    const pending = await getOrder(stop2Id);
    expect(pending.order_status).toBe('out_for_delivery');
    expect(pending.rider_id).toBe(rider.id);
    expect(pending.pickup_otp_verified_at).toBeTruthy();
    expect(pending.batch_id).toBe(batchId);
    expect(pending.batch_index).toBe(2);
    expect(pending.rider_earning).toBe(40);

    const active = await fetchActiveOrders(rider.id);
    expect(active.map((row) => String(row.id))).toEqual([stop2Id]);
    const activeStop = active[0] as Record<string, unknown>;
    expect(activeStop.order_status).toBe('out_for_delivery');
    expect(activeStop.batch_id).toBe(batchId);
    expect(activeStop.batch_index).toBe(2);
    expect(Number(activeStop.rider_earning)).toBe(40);

    await setRiderAt(rider.id, pending.lat!, pending.lng!);
    const second = await markOrderAsDeliveredRider(token, stop2Id, rider.id);
    expect(second.success, second.success ? '' : second.error).toBe(true);
    const secondDelivered = await getOrder(stop2Id);
    expect(secondDelivered.order_status).toBe('delivered');
    expect(secondDelivered.delivered_at).toBeTruthy();
    expect(secondDelivered.rider_earning).toBe(40);

    const totalsAfterAll = await riderTotals(rider.id);
    expect(totalsAfterAll.deliveries).toBe(totalsBefore.deliveries + 2);
    expect(totalsAfterAll.earnings).toBe(totalsBefore.earnings + 75);

    // Repeats never duplicate credit.
    const repeatOverride = await ownerConfirmDelivery(stop1Id, 'Repeat unreachable override');
    expect(repeatOverride.success).toBe(true);
    const repeatDelivery = await markOrderAsDeliveredRider(token, stop2Id, rider.id);
    expect(repeatDelivery.success).toBe(true);
    expect(await riderTotals(rider.id)).toEqual(totalsAfterAll);
  });

  it('serializes owner cancellation against rider pickup verification with no stale batch or lost survivor state', async () => {
    const { rider, token, stop1Id, stop2Id, batchId } = await setupBatchedPair();
    await signInAdmin();

    const [pickupRes, cancelRes] = await Promise.all([
      verifyRiderPickupCode(token, stop1Id, rider.id, STOP1_CODE),
      cancelOrderByOwner(stop1Id, 'Concurrent owner cancel'),
    ]);

    const successes = [pickupRes.success, cancelRes.success].filter(Boolean);
    expect(successes).toHaveLength(1);

    const target = await getOrder(stop1Id);
    const sibling = await getOrder(stop2Id);

    if (cancelRes.success) {
      expect(pickupRes.success).toBe(false);
      expect(target.order_status).toBe('cancelled');
      expect(target.batch_id).toBeNull();
      expect(target.batch_index).toBeNull();
      expect(sibling.order_status).toBe('ready');
      expect(sibling.rider_id).toBe(rider.id);
      expect(sibling.batch_id).toBeNull();
      expect(sibling.batch_index).toBeNull();
      // Sibling solo base 36 + frozen peak 10 = 46.
      expect(sibling.rider_earning).toBe(46);
      expect(sibling.duration_seconds).toBe(420);
      expect(sibling.eta_minutes).toBe(7);
      expect(await getBatchRow(batchId)).toBeNull();
    } else {
      expect(pickupRes.success).toBe(true);
      expect(target.order_status).toBe('out_for_delivery');
      expect(target.pickup_otp_verified_at).toBeTruthy();
      expect(target.batch_id).toBe(batchId);
      expect(sibling.order_status).toBe('ready');
      expect(sibling.batch_id).toBe(batchId);
      expect(await getBatchRow(batchId)).not.toBeNull();
    }
  });

  it('serializes customer cancellation against second-order acceptance without duplicate assignment, payout, or stale batch', async () => {
    const { rider, token, activeId, activePhone, candidateId } = await setupAutoPair();
    const offerRes = await getOffersForRider(token);
    expect(offerRes.success, offerRes.success ? '' : offerRes.error).toBe(true);
    const offer = offerRes.secondOrderOffer;
    expect(offer).not.toBeNull();
    expect(offer?.activeOrderId).toBe(activeId);
    expect(offer?.candidateOrderId).toBe(candidateId);

    await signInCustomer(activePhone, [activeId]);
    const [acceptRes, cancelRes] = await Promise.all([
      acceptSecondOrderOffer(token, rider.id, offer!),
      cancelOrder(activeId, 'Concurrent customer cancel'),
    ]);

    expect(cancelRes.success, cancelRes.success ? '' : cancelRes.error).toBe(true);
    const activeAfter = await getOrder(activeId);
    const candidateAfter = await getOrder(candidateId);
    expect(activeAfter.order_status).toBe('cancelled');
    expect(activeAfter.batch_id).toBeNull();
    expect(activeAfter.batch_index).toBeNull();
    expect(candidateAfter.batch_id).toBeNull();
    expect(candidateAfter.batch_index).toBeNull();
    expect(await countBatchesForRider(rider.id)).toBe(0);

    if (acceptRes.success) {
      // Acceptance won the race; the guarded cancel still detached and restored the survivor solo.
      expect(candidateAfter.rider_id).toBe(rider.id);
      expect(candidateAfter.order_status).toBe('ready');
      expect(candidateAfter.rider_earning).toBe(27);
      expect(candidateAfter.rider_base_pay).toBe(20);
      expect(candidateAfter.rider_return_pay).toBe(0);
      expect(candidateAfter.rider_peak_pay).toBe(7);
      expect(candidateAfter.duration_seconds).toBe(420);
      expect(candidateAfter.eta_minutes).toBe(7);
    } else {
      expect(candidateAfter.rider_id).toBeNull();
      expect(candidateAfter.order_status).toBe('ready');
    }
  });

  it('keeps owner dispatch/cancellation races consistent and never leaves a stuck batch', async () => {
    const { rider, stop1Id, stop2Id, batchId } = await setupBatchedPair();
    await signInAdmin();

    const [dispatchRes, cancelRes] = await Promise.all([
      dispatchOrder(stop1Id),
      cancelOrderByOwner(stop1Id, 'Concurrent owner cancel'),
    ]);

    const target = await getOrder(stop1Id);
    const sibling = await getOrder(stop2Id);

    if (cancelRes.success) {
      expect(dispatchRes.success).toBe(false);
      expect(target.order_status).toBe('cancelled');
      expect(target.batch_id).toBeNull();
      expect(sibling.order_status).toBe('ready');
      expect(sibling.batch_id).toBeNull();
      expect(sibling.batch_index).toBeNull();
      expect(sibling.rider_id).toBe(rider.id);
      expect(sibling.rider_earning).toBe(46);
      expect(await getBatchRow(batchId)).toBeNull();
    } else {
      expect(dispatchRes.success).toBe(true);
      expect(target.order_status).toBe('out_for_delivery');
      expect(target.pickup_otp_verified_at).toBeTruthy();
      expect(target.batch_id).toBe(batchId);
      expect(sibling.order_status).toBe('ready');
      expect(sibling.batch_id).toBe(batchId);
      expect(await getBatchRow(batchId)).not.toBeNull();
    }
  });
});

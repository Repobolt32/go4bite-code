import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/license', () => ({
  getLicenseState: vi.fn(async () => 'active'),
}));

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: vi.fn(async () => ({
    distanceKm: 3,
    durationSeconds: 600,
    polyline: null,
  })),
  getGoogleMapsTripRouteData: vi.fn(async () => ({
    distanceKm: 3,
    durationSeconds: 600,
    polyline: null,
  })),
  getGoogleMapsRouteMatrixData: vi.fn(async () => null),
  getGoogleMapsRouteDataForAddress: vi.fn(async () => ({
    distanceKm: 3,
    durationSeconds: 600,
    polyline: null,
  })),
}));

import {
  acceptOrder,
  getOffersForRider,
  markOrderAsDeliveredRider,
  reportPickupIssue,
  verifyRiderPickupCode,
} from '@/app/actions/riderActions.server';
import { markFoodReady } from '@/app/actions/ownerActions';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { encryptPickupOtp, hashPickupOtp } from '@/lib/pickupOtp';
import { readOwnerDashboardSnapshot } from '@/lib/ownerDashboardRead';
import { readOwnerOrders } from '@/lib/ownerOrdersRead';
import { resetRateLimits } from '@/lib/rateLimit';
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
  type IntegrationOrderRow,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-PICKUP-ISSUE-${uniqueSuffix()}`;
const PICKUP_CODE = '4821';
const ORDER1_CODE = '4821';
const ORDER2_CODE = '7392';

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

async function touchRiderLocation(riderId: string): Promise<void> {
  const r = resto();
  await setRiderAt(riderId, r.lat, r.lng);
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

async function riderTotals(riderId: string): Promise<{ deliveries: number; earnings: number }> {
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

async function newRider() {
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('86'),
    isOnline: true,
  });
  createdRiderIds.push(rider.id);
  await touchRiderLocation(rider.id);
  return rider;
}

async function newOrder(overrides: Partial<SeedOrderInput> = {}): Promise<string> {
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
  const { error: polylineError } = await supabaseAdmin
    .from('orders')
    .update({ route_polyline: 'integration-test-polyline' })
    .eq('id', id);
  if (polylineError) throw new Error(`[integration] seed route polyline: ${polylineError.message}`);
  return id;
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

async function assignHeld(orderId: string, riderId: string, extra: Record<string, unknown> = {}) {
  await patchOrder(orderId, {
    rider_id: riderId,
    rider_phone: '9000000001',
    rider_accepted_at: pastIso(15),
    ...extra,
  });
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

function sameInstant(actual: string | null, expected: string | null): boolean {
  if (actual == null || expected == null) return actual === expected;
  return Date.parse(actual) === Date.parse(expected);
}

function assertCommitmentFieldsPreserved(
  row: IntegrationOrderRow,
  expected: {
    acceptedAt: string | null;
    prepDeadline: string | null;
    foodReadyAt: string | null;
    durationSeconds: number | null;
    etaMinutes: number | null;
  },
) {
  expect(sameInstant(row.accepted_at, expected.acceptedAt)).toBe(true);
  expect(sameInstant(row.prep_deadline, expected.prepDeadline)).toBe(true);
  expect(sameInstant(row.food_ready_at, expected.foodReadyAt)).toBe(true);
  expect(row.duration_seconds).toBe(expected.durationSeconds);
  expect(row.eta_minutes).toBe(expected.etaMinutes);
}

describe('Ticket #212 pickup-issue recovery and owner readiness reconfirmation', () => {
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

  it('reverts a single held ready parcel to preparing/unassigned, suppresses offers, keeps reads pure, and reconfirms without resetting timestamps', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const acceptedAt = pastIso(18);
    const prepDeadline = futureIso(25);
    const foodReadyAt = pastIso(7);
    const orderId = await newOrder({
      customerName: `${TAG}-SINGLE`,
      acceptedAt,
      prepDeadline,
      foodReadyAt,
      etaMinutes: 22,
      durationSeconds: 840,
      riderEarning: 45,
    });
    await assignHeld(orderId, rider.id, { accepted_at: acceptedAt, prep_deadline: prepDeadline });

    const report = await reportPickupIssue(token, orderId, rider.id);
    expect(report.success, report.success ? '' : report.error).toBe(true);
    expect(report.data?.reason).toBe('recovered');
    expect(report.data?.survivorOrderId).toBeNull();
    expect(report.data?.batchDeleted).toBe(false);

    const reverted = await getOrder(orderId);
    expect(reverted.order_status).toBe('preparing');
    expect(reverted.rider_id).toBeNull();
    expect(reverted.rider_phone).toBeNull();
    expect(reverted.rider_accepted_at).toBeNull();
    expect(reverted.pickup_issue_at).toBeTruthy();
    expect(reverted.batch_id).toBeNull();
    expect(reverted.batch_index).toBeNull();
    expect(reverted.rider_earning).toBeNull();
    expect(reverted.rider_base_pay).toBeNull();
    expect(reverted.rider_return_pay).toBeNull();
    expect(reverted.payment_status).toBe('pending');
    expect(reverted.cancellation_stage).toBeNull();
    expect(reverted.cancellation_refund_amount ?? 0).toBe(0);
    assertCommitmentFieldsPreserved(reverted, {
      acceptedAt,
      prepDeadline,
      foodReadyAt,
      durationSeconds: 840,
      etaMinutes: 22,
    });

    const issueAt = reverted.pickup_issue_at;

    // Offer generation excludes the suppressed preparing parcel for every rider.
    const offers = await getOffersForRider(token);
    expect(offers.success).toBe(true);
    expect((offers.data ?? []).some((o) => o.id === orderId)).toBe(false);
    expect(offers.secondOrderOffer ?? null).toBeNull();

    // Solo acceptance refuses a parcel awaiting readiness reconfirmation.
    const accept = await acceptOrder(token, orderId, rider.id);
    expect(accept.success).toBe(false);
    expect(accept.error).toMatch(/pickup issue|readiness/i);
    expect((await getOrder(orderId)).rider_id).toBeNull();

    // Owner list/snapshot reads expose pickup_issue_at and never mutate state.
    const beforeReads = await getOrder(orderId);
    const ownerList = await readOwnerOrders({ query: TAG });
    expect(ownerList.success).toBe(true);
    const listRow = (ownerList.data ?? []).find((row) => row.id === orderId);
    expect(listRow?.pickup_issue_at).toBe(issueAt);
    const snapshot = await readOwnerDashboardSnapshot({
      query: TAG,
      includeUsage: false,
      includeCancelled: false,
      includePendingReturns: false,
    });
    expect(snapshot.success).toBe(true);
    expect((snapshot.data?.orders ?? []).find((row) => row.id === orderId)?.pickup_issue_at).toBe(issueAt);
    expect(await getOrder(orderId)).toEqual(beforeReads);

    // Repeating the report after release is a safe refusal and changes nothing.
    const repeat = await reportPickupIssue(token, orderId, rider.id);
    expect(repeat.success).toBe(false);
    expect(repeat.refresh).toBe(true);
    const afterRepeat = await getOrder(orderId);
    expect(afterRepeat.pickup_issue_at).toBe(issueAt);
    expect(afterRepeat.rider_id).toBeNull();
    expect(sameInstant(afterRepeat.accepted_at, acceptedAt)).toBe(true);
    expect(sameInstant(afterRepeat.food_ready_at, foodReadyAt)).toBe(true);

    // Owner Food Is Ready reconfirms readiness, clears the marker and keeps original food_ready_at.
    await signInAdmin();
    const reconfirm = await markFoodReady(orderId);
    expect(reconfirm.success, reconfirm.success ? '' : reconfirm.error).toBe(true);
    const reconfirmed = await getOrder(orderId);
    expect(reconfirmed.order_status).toBe('ready');
    expect(reconfirmed.pickup_issue_at).toBeNull();
    expect(sameInstant(reconfirmed.food_ready_at, foodReadyAt)).toBe(true);
    assertCommitmentFieldsPreserved(reconfirmed, {
      acceptedAt,
      prepDeadline,
      foodReadyAt,
      durationSeconds: 840,
      etaMinutes: 22,
    });

    // Repeated reconfirmation rejects without touching timestamps.
    const repeatReconfirm = await markFoodReady(orderId);
    expect(repeatReconfirm.success).toBe(false);
    expect(repeatReconfirm.error).toBe('Can only mark preparing orders as ready');
    const afterRepeatReconfirm = await getOrder(orderId);
    expect(afterReconfirmOrderKey(afterRepeatReconfirm)).toBe(afterReconfirmOrderKey(reconfirmed));

    // Parcel is offerable again only after reconfirmation.
    const offersAfter = await getOffersForRider(token);
    expect(offersAfter.success).toBe(true);
    expect((offersAfter.data ?? []).some((o) => o.id === orderId)).toBe(true);
    const accepted = await acceptOrder(token, orderId, rider.id);
    expect(accepted.success, accepted.success ? '' : accepted.error).toBe(true);
    expect((await getOrder(orderId)).rider_id).toBe(rider.id);
  });

  it('separates a pre-pickup batch: releases only the missing parcel, restores the survivor solo metrics with frozen peak, deletes the batch, and preserves commitment timestamps', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const r = resto();

    const missingAcceptedAt = pastIso(18);
    const missingPrepDeadline = futureIso(24);
    const missingFoodReadyAt = pastIso(9);
    const survivorAcceptedAt = pastIso(18);
    const survivorPrepDeadline = futureIso(26);
    const survivorFoodReadyAt = pastIso(8);

    const missingId = await newOrder({
      customerName: `${TAG}-MISSING`,
      orderStatus: 'ready',
      acceptedAt: missingAcceptedAt,
      prepDeadline: missingPrepDeadline,
      foodReadyAt: missingFoodReadyAt,
      durationSeconds: 900,
      etaMinutes: 20,
      distanceKm: 5,
      riderEarning: 120,
      riderBasePay: 80,
      riderReturnPay: 0,
      riderPeakPay: 15,
      lat: r.lat + 0.004,
      lng: r.lng,
    });
    const survivorId = await newOrder({
      customerName: `${TAG}-SURVIVOR`,
      orderStatus: 'ready',
      acceptedAt: survivorAcceptedAt,
      prepDeadline: survivorPrepDeadline,
      foodReadyAt: survivorFoodReadyAt,
      durationSeconds: 1200,
      etaMinutes: 25,
      distanceKm: 5,
      riderEarning: 120,
      riderBasePay: 80,
      riderReturnPay: 0,
      riderPeakPay: 15,
      lat: r.lat + 0.009,
      lng: r.lng,
    });
    await assignHeld(missingId, rider.id, {
      accepted_at: missingAcceptedAt,
      prep_deadline: missingPrepDeadline,
    });
    await assignHeld(survivorId, rider.id, {
      accepted_at: survivorAcceptedAt,
      prep_deadline: survivorPrepDeadline,
    });

    const batchId = await createBatch(rider.id, [missingId, survivorId]);
    await patchOrder(missingId, { batch_id: batchId, batch_index: 1 });
    await patchOrder(survivorId, { batch_id: batchId, batch_index: 2 });
    await seedPickupCode(missingId, ORDER1_CODE);
    await seedPickupCode(survivorId, ORDER2_CODE);

    const report = await reportPickupIssue(token, missingId, rider.id);
    expect(report.success, report.success ? '' : report.error).toBe(true);
    expect(report.data?.reason).toBe('separated');
    expect(report.data?.releasedOrderId).toBe(missingId);
    expect(report.data?.survivorOrderId).toBe(survivorId);
    expect(report.data?.batchDeleted).toBe(true);

    const missing = await getOrder(missingId);
    expect(missing.order_status).toBe('preparing');
    expect(missing.rider_id).toBeNull();
    expect(missing.rider_phone).toBeNull();
    expect(missing.rider_accepted_at).toBeNull();
    expect(missing.pickup_issue_at).toBeTruthy();
    expect(missing.batch_id).toBeNull();
    expect(missing.batch_index).toBeNull();
    expect(missing.rider_earning).toBeNull();
    expect(missing.rider_base_pay).toBeNull();
    expect(missing.rider_return_pay).toBeNull();
    expect(missing.rider_peak_pay).toBe(15);
    expect(missing.payment_status).toBe('pending');
    expect(missing.cancellation_stage).toBeNull();
    assertCommitmentFieldsPreserved(missing, {
      acceptedAt: missingAcceptedAt,
      prepDeadline: missingPrepDeadline,
      foodReadyAt: missingFoodReadyAt,
      durationSeconds: 900,
      etaMinutes: 20,
    });

    // Survivor stays with the rider; solo metrics restored from distance 5 km
    // and mocked 600 s route with the frozen 15 peak: base 60, return 0, +15 = 75.
    const survivor = await getOrder(survivorId);
    expect(survivor.order_status).toBe('ready');
    expect(survivor.rider_id).toBe(rider.id);
    expect(survivor.rider_phone).toBe('9000000001');
    expect(survivor.pickup_issue_at).toBeNull();
    expect(survivor.batch_id).toBeNull();
    expect(survivor.batch_index).toBeNull();
    expect(survivor.rider_earning).toBe(75);
    expect(survivor.rider_base_pay).toBe(60);
    expect(survivor.rider_return_pay).toBe(0);
    expect(survivor.duration_seconds).toBe(600);
    expect(survivor.eta_minutes).toBe(10);
    expect(survivor.rider_peak_pay).toBe(15);
    expect(survivor.pickup_otp_verified_at).toBeNull();
    expect(survivor.rider_started_at).toBeNull();
    assertCommitmentFieldsPreserved(survivor, {
      acceptedAt: survivorAcceptedAt,
      prepDeadline: survivorPrepDeadline,
      foodReadyAt: survivorFoodReadyAt,
      durationSeconds: 600,
      etaMinutes: 10,
    });

    // Batch row is deleted after membership clearing.
    expect(await getBatchRow(batchId)).toBeNull();

    // No duplicate assignment: the rider keeps only the surviving parcel.
    const { data: riderActive, error: activeErr } = await supabaseAdmin
      .from('orders')
      .select('id')
      .eq('rider_id', rider.id)
      .not('order_status', 'in', '("delivered","cancelled")');
    expect(activeErr).toBeNull();
    expect((riderActive ?? []).map((row) => (row as { id: string }).id)).toEqual([survivorId]);

    // Missing parcel is suppressed from offers; survivor remains held solo.
    const offers = await getOffersForRider(token);
    expect(offers.success).toBe(true);
    expect(offers.secondOrderOffer?.candidateOrderId ?? null).not.toBe(missingId);

    const repeat = await reportPickupIssue(token, missingId, rider.id);
    expect(repeat.success).toBe(false);
    expect(repeat.refresh).toBe(true);
    const missingAgain = await getOrder(missingId);
    expect(missingAgain.pickup_issue_at).toBe(missing.pickup_issue_at);
    expect(missingAgain.order_status).toBe('preparing');
    expect(missingAgain.rider_id).toBeNull();
    expect((await getOrder(survivorId)).rider_earning).toBe(75);
  });

  it('clears stale batched payout on a released parcel, then re-accepts it solo with return pay, frozen peak, matching offer display, and solo delivery credit', async () => {
    await setPayoutSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    const firstRider = await newRider();
    const firstToken = await mintRiderToken(firstRider);
    const observer = await newRider();
    const observerToken = await mintRiderToken(observer);
    const r = resto();
    const stop1Lat = r.lat + 0.004;
    const stop1Lng = r.lng;

    const releasedId = await newOrder({
      customerName: `${TAG}-RELEASED`,
      orderStatus: 'ready',
      distanceKm: 5,
      durationSeconds: 900,
      etaMinutes: 20,
      riderEarning: 75,
      riderBasePay: 60,
      riderReturnPay: 0,
      riderPeakPay: 15,
      lat: stop1Lat,
      lng: stop1Lng,
    });
    const survivorId = await newOrder({
      customerName: `${TAG}-SURVIVOR-REACCEPT`,
      orderStatus: 'ready',
      distanceKm: 3,
      durationSeconds: 840,
      etaMinutes: 22,
      riderEarning: 46,
      riderBasePay: 36,
      riderReturnPay: 0,
      riderPeakPay: 10,
      lat: r.lat + 0.009,
      lng: r.lng,
    });
    await assignHeld(releasedId, firstRider.id);
    await assignHeld(survivorId, firstRider.id);
    const batchId = await createBatch(firstRider.id, [releasedId, survivorId]);
    await patchOrder(releasedId, { batch_id: batchId, batch_index: 1 });
    await patchOrder(survivorId, { batch_id: batchId, batch_index: 2 });
    await seedPickupCode(releasedId, ORDER1_CODE);

    const report = await reportPickupIssue(firstToken, releasedId, firstRider.id);
    expect(report.success, report.success ? '' : report.error).toBe(true);
    expect(report.data?.reason).toBe('separated');
    expect(report.data?.survivorOrderId).toBe(survivorId);

    const released = await getOrder(releasedId);
    expect(released.order_status).toBe('preparing');
    expect(released.rider_id).toBeNull();
    expect(released.rider_earning).toBeNull();
    expect(released.rider_base_pay).toBeNull();
    expect(released.rider_return_pay).toBeNull();
    expect(released.rider_peak_pay).toBe(15);
    expect(released.pickup_issue_at).toBeTruthy();
    expect(released.batch_id).toBeNull();

    await signInAdmin();
    const reconfirm = await markFoodReady(releasedId);
    expect(reconfirm.success, reconfirm.success ? '' : reconfirm.error).toBe(true);
    const reconfirmed = await getOrder(releasedId);
    expect(reconfirmed.order_status).toBe('ready');
    expect(reconfirmed.pickup_issue_at).toBeNull();
    expect(reconfirmed.rider_earning).toBeNull();
    expect(reconfirmed.rider_base_pay).toBeNull();
    expect(reconfirmed.rider_return_pay).toBeNull();
    expect(reconfirmed.rider_peak_pay).toBe(15);

    // Solo quote/offer display: base 5*12=60 + return 5*3=15 + frozen peak 15 = 90.
    const offers = await getOffersForRider(observerToken);
    expect(offers.success).toBe(true);
    const offered = (offers.data ?? []).find((row) => row.id === releasedId);
    expect(offered?.rider_earning).toBe(90);

    const accepted = await acceptOrder(observerToken, releasedId, observer.id);
    expect(accepted.success, accepted.success ? '' : accepted.error).toBe(true);
    expect(accepted.earning).toBe(90);
    const acceptedRow = await getOrder(releasedId);
    expect(acceptedRow.rider_id).toBe(observer.id);
    expect(acceptedRow.rider_earning).toBe(90);
    expect(acceptedRow.rider_base_pay).toBe(60);
    expect(acceptedRow.rider_return_pay).toBe(15);
    expect(acceptedRow.rider_peak_pay).toBe(15);

    await setRiderAt(observer.id, stop1Lat, stop1Lng);
    const verify = await verifyRiderPickupCode(observerToken, releasedId, observer.id, ORDER1_CODE);
    expect(verify.success, verify.success ? '' : verify.error).toBe(true);
    const totalsBefore = await riderTotals(observer.id);
    const delivered = await markOrderAsDeliveredRider(observerToken, releasedId, observer.id);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
    const deliveredRow = await getOrder(releasedId);
    expect(deliveredRow.order_status).toBe('delivered');
    expect(deliveredRow.rider_earning).toBe(90);
    const totalsAfter = await riderTotals(observer.id);
    expect(totalsAfter.deliveries).toBe(totalsBefore.deliveries + 1);
    expect(totalsAfter.earnings).toBe(totalsBefore.earnings + 90);
  });

  it('refuses collected, pickup-verified, pickup-started, and closed-code batches without mutating state', async () => {
    // Already collected through real pickup verification.
    const collectedRider = await newRider();
    const collectedToken = await mintRiderToken(collectedRider);
    const collectedId = await newOrder({ customerName: `${TAG}-COLLECTED` });
    await assignHeld(collectedId, collectedRider.id);
    await seedPickupCode(collectedId, PICKUP_CODE);
    const collected = await verifyRiderPickupCode(
      collectedToken,
      collectedId,
      collectedRider.id,
      PICKUP_CODE,
    );
    expect(collected.success, collected.success ? '' : collected.error).toBe(true);
    const collectedBefore = await getOrder(collectedId);
    expect(collectedBefore.order_status).toBe('out_for_delivery');
    const collectedReport = await reportPickupIssue(collectedToken, collectedId, collectedRider.id);
    expect(collectedReport.success).toBe(false);
    expect(collectedReport.refresh).toBe(true);
    expect(collectedReport.error).toMatch(/already collected|out for delivery/i);
    expect(await getOrder(collectedId)).toEqual(collectedBefore);

    // Pickup-verified while still ready (uncertain/in-progress verification).
    const verifiedRider = await newRider();
    const verifiedToken = await mintRiderToken(verifiedRider);
    const verifiedOnlyId = await newOrder({ customerName: `${TAG}-VERIFIED` });
    await assignHeld(verifiedOnlyId, verifiedRider.id);
    const verifiedAt = pastIso(1);
    await patchOrder(verifiedOnlyId, { pickup_otp_verified_at: verifiedAt });
    const verifiedBefore = await getOrder(verifiedOnlyId);
    const verifiedReport = await reportPickupIssue(
      verifiedToken,
      verifiedOnlyId,
      verifiedRider.id,
    );
    expect(verifiedReport.success).toBe(false);
    expect(verifiedReport.refresh).toBe(true);
    expect(verifiedReport.error).toMatch(/already collected|out for delivery/i);
    expect(await getOrder(verifiedOnlyId)).toEqual(verifiedBefore);

    // Pickup started marker without verification.
    const startedRider = await newRider();
    const startedToken = await mintRiderToken(startedRider);
    const startedId = await newOrder({ customerName: `${TAG}-STARTED` });
    await assignHeld(startedId, startedRider.id);
    await patchOrder(startedId, { rider_started_at: pastIso(1) });
    const startedBefore = await getOrder(startedId);
    const startedReport = await reportPickupIssue(startedToken, startedId, startedRider.id);
    expect(startedReport.success).toBe(false);
    expect(startedReport.refresh).toBe(true);
    expect(startedReport.error).toMatch(/pickup has already started/i);
    expect(await getOrder(startedId)).toEqual(startedBefore);

    // Pre-pickup batch with a closed pickup code on one parcel refuses separation.
    const batchRider = await newRider();
    const batchToken = await mintRiderToken(batchRider);
    const batchOrder1 = await newOrder({ customerName: `${TAG}-CLOSED-B1` });
    const batchOrder2 = await newOrder({ customerName: `${TAG}-CLOSED-B2` });
    await assignHeld(batchOrder1, batchRider.id);
    await assignHeld(batchOrder2, batchRider.id);
    const batchId = await createBatch(batchRider.id, [batchOrder1, batchOrder2]);
    await patchOrder(batchOrder1, { batch_id: batchId, batch_index: 1 });
    await patchOrder(batchOrder2, { batch_id: batchId, batch_index: 2 });
    await seedPickupCode(batchOrder1, ORDER1_CODE);
    await seedPickupCode(batchOrder2, ORDER2_CODE);
    const { error: closeErr } = await supabaseAdmin
      .from('order_pickup_codes')
      .update({
        closed_at: new Date().toISOString(),
        closed_reason: 'dispatched',
        closed_by: 'owner',
      })
      .eq('order_id', batchOrder1);
    if (closeErr) throw new Error(`[integration] close pickup code: ${closeErr.message}`);

    const batch1Before = await getOrder(batchOrder1);
    const batch2Before = await getOrder(batchOrder2);
    const closedReport = await reportPickupIssue(batchToken, batchOrder1, batchRider.id);
    expect(closedReport.success).toBe(false);
    expect(closedReport.refresh).toBe(true);
    expect(closedReport.error).toMatch(/pickup has already started/i);
    expect(await getOrder(batchOrder1)).toEqual(batch1Before);
    expect(await getOrder(batchOrder2)).toEqual(batch2Before);
    expect(await getBatchRow(batchId)).not.toBeNull();
  });

  it('does not trigger pickup-issue recovery on a wrong OTP code', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const orderId = await newOrder({ customerName: `${TAG}-WRONG-OTP` });
    await assignHeld(orderId, rider.id);
    await seedPickupCode(orderId, PICKUP_CODE);

    const before = await getOrder(orderId);
    const wrong = await verifyRiderPickupCode(token, orderId, rider.id, '9999');
    expect(wrong.success).toBe(false);
    expect(wrong.error).toMatch(/Incorrect pickup code/i);

    const after = await getOrder(orderId);
    expect(after.order_status).toBe('ready');
    expect(after.rider_id).toBe(rider.id);
    expect(after.rider_phone).toBe('9000000001');
    expect(after.pickup_issue_at).toBeNull();
    expect(after.batch_id).toBeNull();
    expect(after.accepted_at).toBe(before.accepted_at);
    expect(after.food_ready_at).toBe(before.food_ready_at);

    const { data: codeRow, error: codeErr } = await supabaseAdmin
      .from('order_pickup_codes')
      .select('attempts, closed_at')
      .eq('order_id', orderId)
      .maybeSingle();
    expect(codeErr).toBeNull();
    expect((codeRow as { attempts: number | null; closed_at: string | null } | null)?.attempts).toBe(1);
    expect((codeRow as { closed_at: string | null } | null)?.closed_at).toBeNull();
  });
});

function afterReconfirmOrderKey(row: IntegrationOrderRow) {
  return JSON.stringify({
    order_status: row.order_status,
    pickup_issue_at: row.pickup_issue_at,
    food_ready_at: row.food_ready_at,
    accepted_at: row.accepted_at,
    prep_deadline: row.prep_deadline,
  });
}

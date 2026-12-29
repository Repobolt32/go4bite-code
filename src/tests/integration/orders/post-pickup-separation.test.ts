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
import { markFoodReady, ownerConfirmDelivery } from '@/app/actions/ownerActions';
import { fetchActiveOrders, readRiderDashboardData } from '@/lib/riderDashboardRead';
import { readOwnerOrders } from '@/lib/ownerOrdersRead';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { encryptPickupOtp, hashPickupOtp } from '@/lib/pickupOtp';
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

const TAG = `IT-POST-PICKUP-${uniqueSuffix()}`;
const ORDER1_CODE = '4821';
const ORDER2_CODE = '7392';
const RIDER_PHONE = '9000000001';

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
  const { error } = await supabaseAdmin
    .from('orders')
    .update({ route_polyline: 'integration-test-polyline' })
    .eq('id', id);
  if (error) throw new Error(`[integration] seed route polyline: ${error.message}`);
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
    rider_phone: RIDER_PHONE,
    rider_accepted_at: pastIso(15),
    ...extra,
  });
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

interface BatchedPairOptions {
  collectedIndex: 1 | 2;
  stop1Overrides?: Partial<SeedOrderInput>;
  stop2Overrides?: Partial<SeedOrderInput>;
}

async function setupBatchedPair(options: BatchedPairOptions) {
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
  const stop1Id = await newOrder({ ...stop1Base, ...options.stop1Overrides });
  const stop2Id = await newOrder({ ...stop2Base, ...options.stop2Overrides });

  const batchId = await createBatch(rider.id, [stop1Id, stop2Id]);
  await patchOrder(stop1Id, {
    rider_phone: RIDER_PHONE,
    batch_id: batchId,
    batch_index: 1,
  });
  await patchOrder(stop2Id, {
    rider_phone: RIDER_PHONE,
    batch_id: batchId,
    batch_index: 2,
  });
  await seedPickupCode(stop1Id, ORDER1_CODE);
  await seedPickupCode(stop2Id, ORDER2_CODE);

  const collectedId = options.collectedIndex === 1 ? stop1Id : stop2Id;
  const uncollectedId = options.collectedIndex === 1 ? stop2Id : stop1Id;
  const collectedCode = options.collectedIndex === 1 ? ORDER1_CODE : ORDER2_CODE;
  const verify = await verifyRiderPickupCode(token, collectedId, rider.id, collectedCode);
  expect(verify.success, verify.success ? '' : verify.error).toBe(true);

  return { rider, token, stop1Id, stop2Id, batchId, collectedId, uncollectedId };
}

async function riderTotalDeliveries(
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

function assertTimestampsPreserved(row: IntegrationOrderRow, expected: IntegrationOrderRow): void {
  expect(sameInstant(row.accepted_at, expected.accepted_at)).toBe(true);
  expect(sameInstant(row.prep_deadline, expected.prep_deadline)).toBe(true);
  expect(sameInstant(row.food_ready_at, expected.food_ready_at)).toBe(true);
}

describe('Ticket #213 post-pickup trip separation against real DB', () => {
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

  it('separates after partial pickup, protects the collected survivor, restores solo payout with frozen peak and final-stop return pay, and releases only the uncollected parcel', async () => {
    await setPayoutSettings({ return_pay_enabled: true, return_pay_per_km: 3 });
    const { rider, token, batchId, collectedId, uncollectedId } = await setupBatchedPair({
      collectedIndex: 1,
    });

    const collectedBefore = await getOrder(collectedId);
    const uncollectedBefore = await getOrder(uncollectedId);
    expect(collectedBefore.order_status).toBe('out_for_delivery');
    expect(collectedBefore.pickup_otp_verified_at).toBeTruthy();
    expect(collectedBefore.rider_started_at).toBeTruthy();
    expect(uncollectedBefore.order_status).toBe('ready');
    expect(uncollectedBefore.pickup_otp_verified_at).toBeNull();

    // Refresh/disconnect between verifications: authoritative reads show the
    // collected parcel and the ready uncollected sibling in the same batch.
    const refreshed = await fetchActiveOrders(rider.id);
    const refreshedById = new Map(
      refreshed.map((row) => [String(row.id), row as Record<string, unknown>]),
    );
    expect(refreshedById.get(collectedId)?.order_status).toBe('out_for_delivery');
    expect(refreshedById.get(uncollectedId)?.order_status).toBe('ready');
    expect(refreshedById.get(collectedId)?.pickup_issue_at ?? null).toBeNull();

    const report = await reportPickupIssue(token, uncollectedId, rider.id);
    expect(report.success, report.success ? '' : report.error).toBe(true);
    expect(report.data).toEqual({
      releasedOrderId: uncollectedId,
      survivorOrderId: collectedId,
      batchDeleted: true,
      reason: 'separated',
    });

    // Collected survivor: rider assignment, status, pickup proof, delivery
    // obligation and commitment timestamps preserved; batch cleared; solo
    // payout restored (base round(5*12)=60, return round(5*3)=15, frozen peak 15 => 90).
    const collected = await getOrder(collectedId);
    expect(collected.order_status).toBe('out_for_delivery');
    expect(collected.rider_id).toBe(rider.id);
    expect(collected.rider_phone).toBe(RIDER_PHONE);
    expect(collected.pickup_issue_at).toBeNull();
    expect(
      sameInstant(collected.pickup_otp_verified_at, collectedBefore.pickup_otp_verified_at),
    ).toBe(true);
    expect(sameInstant(collected.rider_started_at, collectedBefore.rider_started_at)).toBe(true);
    expect(sameInstant(collected.rider_accepted_at, collectedBefore.rider_accepted_at)).toBe(true);
    expect(collected.batch_id).toBeNull();
    expect(collected.batch_index).toBeNull();
    expect(collected.rider_earning).toBe(90);
    expect(collected.rider_base_pay).toBe(60);
    expect(collected.rider_return_pay).toBe(15);
    expect(collected.rider_peak_pay).toBe(15);
    expect(collected.duration_seconds).toBe(600);
    expect(collected.eta_minutes).toBe(10);
    assertTimestampsPreserved(collected, collectedBefore);
    expect(collected.delivered_at).toBeNull();
    expect(collected.cancellation_stage).toBeNull();

    // Only the uncollected sibling is released: preparing, unassigned, pickup
    // issue recorded, batch cleared, commitment/history and food_ready_at kept.
    const uncollected = await getOrder(uncollectedId);
    expect(uncollected.order_status).toBe('preparing');
    expect(uncollected.rider_id).toBeNull();
    expect(uncollected.rider_phone).toBeNull();
    expect(uncollected.rider_accepted_at).toBeNull();
    expect(uncollected.pickup_issue_at).toBeTruthy();
    expect(uncollected.batch_id).toBeNull();
    expect(uncollected.batch_index).toBeNull();
    expect(uncollected.rider_earning).toBeNull();
    expect(uncollected.rider_base_pay).toBeNull();
    expect(uncollected.rider_return_pay).toBeNull();
    expect(uncollected.rider_peak_pay).toBe(uncollectedBefore.rider_peak_pay);
    expect(uncollected.payment_status).toBe('pending');
    expect(uncollected.cancellation_stage).toBeNull();
    expect(uncollected.cancellation_refund_amount ?? 0).toBe(0);
    assertTimestampsPreserved(uncollected, uncollectedBefore);
    expect(uncollected.duration_seconds).toBe(uncollectedBefore.duration_seconds);
    expect(uncollected.eta_minutes).toBe(uncollectedBefore.eta_minutes);

    // Batch row deleted after memberships cleared; rider active list retains only survivor.
    expect(await getBatchRow(batchId)).toBeNull();
    const { data: riderActive, error: activeErr } = await supabaseAdmin
      .from('orders')
      .select('id')
      .eq('rider_id', rider.id)
      .not('order_status', 'in', '("delivered","cancelled")');
    expect(activeErr).toBeNull();
    expect((riderActive ?? []).map((row) => (row as { id: string }).id)).toEqual([collectedId]);

    // Owner reads expose pickup_issue_at and never mutate state.
    const ownerList = await readOwnerOrders({ query: TAG });
    expect(ownerList.success).toBe(true);
    expect((ownerList.data ?? []).find((row) => row.id === uncollectedId)?.pickup_issue_at).toBe(
      uncollected.pickup_issue_at,
    );
    expect(await getOrder(uncollectedId)).toEqual(uncollected);
    expect(await getOrder(collectedId)).toEqual(collected);

    // Repeating the report is a safe refusal and changes nothing.
    const repeat = await reportPickupIssue(token, uncollectedId, rider.id);
    expect(repeat.success).toBe(false);
    expect(repeat.refresh).toBe(true);
    const uncollectedAgain = await getOrder(uncollectedId);
    const collectedAgain = await getOrder(collectedId);
    expect(uncollectedAgain.pickup_issue_at).toBe(uncollected.pickup_issue_at);
    expect(uncollectedAgain.order_status).toBe('preparing');
    expect(uncollectedAgain.rider_id).toBeNull();
    expect(collectedAgain.rider_earning).toBe(90);
    expect(collectedAgain.batch_id).toBeNull();
    expect(await getBatchRow(batchId)).toBeNull();
  });

  it('suppresses offers for the released parcel until the owner reconfirms Food Is Ready, preserving original food_ready_at', async () => {
    const { rider, token, collectedId, uncollectedId } = await setupBatchedPair({
      collectedIndex: 1,
    });
    const uncollectedBefore = await getOrder(uncollectedId);
    const collectedBefore = await getOrder(collectedId);

    const report = await reportPickupIssue(token, uncollectedId, rider.id);
    expect(report.success, report.success ? '' : report.error).toBe(true);

    // A fresh online rider sees no offer and cannot accept the suppressed parcel.
    const observer = await newRider();
    const observerToken = await mintRiderToken(observer);
    const offersBefore = await getOffersForRider(observerToken);
    expect(offersBefore.success).toBe(true);
    expect((offersBefore.data ?? []).some((o) => o.id === uncollectedId)).toBe(false);
    expect(offersBefore.secondOrderOffer?.candidateOrderId ?? null).not.toBe(uncollectedId);

    const acceptBefore = await acceptOrder(observerToken, uncollectedId, observer.id);
    expect(acceptBefore.success).toBe(false);
    expect(acceptBefore.error).toMatch(/pickup issue|readiness/i);
    expect((await getOrder(uncollectedId)).rider_id).toBeNull();

    // Owner Food Is Ready reconfirms readiness: clears the marker, preserves original food_ready_at.
    await signInAdmin();
    const reconfirm = await markFoodReady(uncollectedId);
    expect(reconfirm.success, reconfirm.success ? '' : reconfirm.error).toBe(true);
    const reconfirmed = await getOrder(uncollectedId);
    expect(reconfirmed.order_status).toBe('ready');
    expect(reconfirmed.pickup_issue_at).toBeNull();
    expect(reconfirmed.rider_id).toBeNull();
    expect(reconfirmed.rider_phone).toBeNull();
    expect(reconfirmed.rider_earning).toBeNull();
    expect(reconfirmed.rider_base_pay).toBeNull();
    expect(reconfirmed.rider_return_pay).toBeNull();
    expect(reconfirmed.rider_peak_pay).toBe(uncollectedBefore.rider_peak_pay);
    expect(sameInstant(reconfirmed.food_ready_at, uncollectedBefore.food_ready_at)).toBe(true);
    assertTimestampsPreserved(reconfirmed, uncollectedBefore);
    expect(reconfirmed.duration_seconds).toBe(uncollectedBefore.duration_seconds);
    expect(reconfirmed.eta_minutes).toBe(uncollectedBefore.eta_minutes);

    // The collected survivor is untouched by reconfirming the released parcel.
    const collectedAfter = await getOrder(collectedId);
    expect(collectedAfter.order_status).toBe('out_for_delivery');
    expect(collectedAfter.rider_id).toBe(rider.id);
    expect(collectedAfter.pickup_issue_at).toBeNull();
    expect(collectedAfter.batch_id).toBeNull();
    expect(collectedAfter.pickup_otp_verified_at).toBe(collectedBefore.pickup_otp_verified_at);
    expect(collectedAfter.rider_earning).toBe(75);

    // Parcel is offerable and independently acceptable again only after reconfirmation.
    const offersAfter = await getOffersForRider(observerToken);
    expect(offersAfter.success).toBe(true);
    expect((offersAfter.data ?? []).some((o) => o.id === uncollectedId)).toBe(true);
    const accepted = await acceptOrder(observerToken, uncollectedId, observer.id);
    expect(accepted.success, accepted.success ? '' : accepted.error).toBe(true);
    expect(accepted.earning).toBe(46);
    const acceptedRow = await getOrder(uncollectedId);
    expect(acceptedRow.rider_id).toBe(observer.id);
    expect(acceptedRow.rider_earning).toBe(46);
    expect(acceptedRow.rider_base_pay).toBe(36);
    expect(acceptedRow.rider_return_pay).toBe(0);
    expect(acceptedRow.rider_peak_pay).toBe(uncollectedBefore.rider_peak_pay);
  });

  it('keeps a normal partial pickup valid and lets the second parcel be collected independently after refresh', async () => {
    const { rider, token, stop1Id, stop2Id, batchId, collectedId, uncollectedId } =
      await setupBatchedPair({ collectedIndex: 1 });
    expect(collectedId).toBe(stop1Id);
    expect(uncollectedId).toBe(stop2Id);

    // Refresh/disconnect between verifications restores both stops independently.
    const refreshed = await fetchActiveOrders(rider.id);
    const byId = new Map(
      refreshed.map((row) => [String(row.id), row as Record<string, unknown>]),
    );
    expect(byId.get(stop1Id)?.order_status).toBe('out_for_delivery');
    expect(byId.get(stop2Id)?.order_status).toBe('ready');
    expect(byId.get(stop2Id)?.pickup_otp_verified_at ?? null).toBeNull();

    // Reporting the already-collected parcel refuses without changing anything.
    const collectedBefore = await getOrder(stop1Id);
    const reportCollected = await reportPickupIssue(token, stop1Id, rider.id);
    expect(reportCollected.success).toBe(false);
    expect(reportCollected.refresh).toBe(true);
    expect(reportCollected.error).toMatch(/already collected|out for delivery/i);
    expect(await getOrder(stop1Id)).toEqual(collectedBefore);
    expect(await getBatchRow(batchId)).not.toBeNull();

    // The second parcel remains independently collectable after the refresh.
    const second = await verifyRiderPickupCode(token, stop2Id, rider.id, ORDER2_CODE);
    expect(second.success, second.success ? '' : second.error).toBe(true);

    const afterStop1 = await getOrder(stop1Id);
    const afterStop2 = await getOrder(stop2Id);
    expect(afterStop1.order_status).toBe('out_for_delivery');
    expect(afterStop1.pickup_otp_verified_at).toBeTruthy();
    expect(afterStop2.order_status).toBe('out_for_delivery');
    expect(afterStop2.pickup_otp_verified_at).toBeTruthy();
    expect(sameInstant(afterStop2.rider_started_at, afterStop1.rider_started_at)).toBe(true);
    expect(afterStop1.batch_id).toBe(batchId);
    expect(afterStop2.batch_id).toBe(batchId);
    expect(await getBatchRow(batchId)).not.toBeNull();

    const dashboard = await readRiderDashboardData(rider.id);
    expect(dashboard.success).toBe(true);
    expect((dashboard.activeOrders ?? []).map((row) => String(row.id)).sort()).toEqual(
      [stop1Id, stop2Id].sort(),
    );
  });

  it('delivers the collected survivor as a solo trip after separation and credits delivery once', async () => {
    const { rider, token, uncollectedId, collectedId, batchId } = await setupBatchedPair({
      collectedIndex: 1,
    });
    // Baseline: return pay disabled; solo base round(5*12)=60 + frozen peak 15 = 75.
    const report = await reportPickupIssue(token, uncollectedId, rider.id);
    expect(report.success, report.success ? '' : report.error).toBe(true);
    expect(await getBatchRow(batchId)).toBeNull();

    const survivor = await getOrder(collectedId);
    expect(survivor.rider_earning).toBe(75);
    expect(survivor.rider_peak_pay).toBe(15);
    expect(survivor.batch_id).toBeNull();
    expect(survivor.batch_index).toBeNull();

    // Rider reaches the survivor's delivery address with a fresh fix.
    await setRiderAt(rider.id, survivor.lat!, survivor.lng!);
    const totalsBefore = await riderTotalDeliveries(rider.id);

    const delivered = await markOrderAsDeliveredRider(token, collectedId, rider.id);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
    const deliveredRow = await getOrder(collectedId);
    expect(deliveredRow.order_status).toBe('delivered');
    expect(deliveredRow.delivered_at).toBeTruthy();
    expect(deliveredRow.rider_earning).toBe(75);
    expect(deliveredRow.rider_peak_pay).toBe(15);
    expect(deliveredRow.batch_id).toBeNull();

    const totalsAfter = await riderTotalDeliveries(rider.id);
    expect(totalsAfter.deliveries).toBe(totalsBefore.deliveries + 1);
    expect(totalsAfter.earnings).toBe(totalsBefore.earnings + 75);

    // Repeat delivery is idempotent and never credits a second time.
    const replay = await markOrderAsDeliveredRider(token, collectedId, rider.id);
    expect(replay.success).toBe(true);
    expect(await riderTotalDeliveries(rider.id)).toEqual(totalsAfter);

    // Delivered earnings are never rewritten by a later pickup-issue report.
    const reportDelivered = await reportPickupIssue(token, collectedId, rider.id);
    expect(reportDelivered.success).toBe(false);
    expect(await getOrder(collectedId)).toEqual(deliveredRow);
  });

  it('clears the stop-2 batch guard for a collected stop-2 survivor and lets the owner complete delivery once', async () => {
    const { rider, token, stop2Id, uncollectedId, collectedId, batchId } =
      await setupBatchedPair({ collectedIndex: 2 });
    expect(collectedId).toBe(stop2Id);

    const report = await reportPickupIssue(token, uncollectedId, rider.id);
    expect(report.success, report.success ? '' : report.error).toBe(true);
    expect(report.data).toMatchObject({
      releasedOrderId: uncollectedId,
      survivorOrderId: stop2Id,
      batchDeleted: true,
    });

    // Stop 2 survivor: solo base round(3*12)=36 + frozen peak 10 = 46 (return pay off).
    const survivor = await getOrder(stop2Id);
    expect(survivor.order_status).toBe('out_for_delivery');
    expect(survivor.rider_id).toBe(rider.id);
    expect(survivor.pickup_otp_verified_at).toBeTruthy();
    expect(survivor.batch_id).toBeNull();
    expect(survivor.batch_index).toBeNull();
    expect(survivor.rider_earning).toBe(46);
    expect(survivor.rider_base_pay).toBe(36);
    expect(survivor.rider_return_pay).toBe(0);
    expect(survivor.rider_peak_pay).toBe(10);
    expect(survivor.duration_seconds).toBe(600);
    expect(survivor.eta_minutes).toBe(10);
    expect(await getBatchRow(batchId)).toBeNull();

    await signInAdmin();
    const totalsBefore = await riderTotalDeliveries(rider.id);
    const override = await ownerConfirmDelivery(stop2Id, 'Integration override after separation');
    expect(override.success, override.success ? '' : override.error).toBe(true);
    const delivered = await getOrder(stop2Id);
    expect(delivered.order_status).toBe('delivered');
    expect(delivered.delivered_at).toBeTruthy();
    expect(delivered.rider_earning).toBe(46);
    expect(delivered.delivery_override_reason).toBe('Integration override after separation');

    const totalsAfter = await riderTotalDeliveries(rider.id);
    expect(totalsAfter.deliveries).toBe(totalsBefore.deliveries + 1);
    expect(totalsAfter.earnings).toBe(totalsBefore.earnings + 46);

    // Repeat owner override is a safe success without a second delivery credit.
    const repeat = await ownerConfirmDelivery(stop2Id, 'Repeat override after separation');
    expect(repeat.success).toBe(true);
    expect(await riderTotalDeliveries(rider.id)).toEqual(totalsAfter);
    expect(await getOrder(stop2Id)).toEqual(delivered);
  });

  it('treats a legacy null frozen peak as zero during post-pickup restoration', async () => {
    await setPayoutSettings({
      return_pay_enabled: true,
      return_pay_per_km: 3,
      peak_pay_enabled: true,
      peak_pay_start: '00:00',
      peak_pay_end: '23:59',
      peak_pay_amount: 50,
    });
    const { rider, token, collectedId, uncollectedId } = await setupBatchedPair({
      collectedIndex: 1,
      stop1Overrides: { riderPeakPay: null, distanceKm: 5 },
    });

    const report = await reportPickupIssue(token, uncollectedId, rider.id);
    expect(report.success, report.success ? '' : report.error).toBe(true);

    // Base round(5*12)=60 + return round(5*3)=15 + legacy null peak 0 = 75.
    const survivor = await getOrder(collectedId);
    expect(survivor.rider_earning).toBe(75);
    expect(survivor.rider_base_pay).toBe(60);
    expect(survivor.rider_return_pay).toBe(15);
    expect(survivor.rider_peak_pay).toBeNull();
    expect(survivor.duration_seconds).toBe(600);
    expect(survivor.eta_minutes).toBe(10);
  });

  it('refuses uncertain, collected, multi-collected, and delivered-sibling batches without mutating state, and never rewrites cancelled or delivered earnings', async () => {
    // Uncertain sibling (pickup verified while still ready) refuses separation.
    {
      const rider = await newRider();
      const token = await mintRiderToken(rider);
      const stop1Id = await newOrder({ customerName: `${TAG}-UNCERTAIN-1` });
      const stop2Id = await newOrder({ customerName: `${TAG}-UNCERTAIN-2` });
      await assignHeld(stop1Id, rider.id);
      await assignHeld(stop2Id, rider.id);
      const batchId = await createBatch(rider.id, [stop1Id, stop2Id]);
      await patchOrder(stop1Id, {
        batch_id: batchId,
        batch_index: 1,
        pickup_otp_verified_at: pastIso(1),
      });
      await patchOrder(stop2Id, { batch_id: batchId, batch_index: 2 });

      const before1 = await getOrder(stop1Id);
      const before2 = await getOrder(stop2Id);
      const res = await reportPickupIssue(token, stop2Id, rider.id);
      expect(res.success).toBe(false);
      expect(res.refresh).toBe(true);
      expect(res.error).toMatch(/pickup has already started/i);
      expect(await getOrder(stop1Id)).toEqual(before1);
      expect(await getOrder(stop2Id)).toEqual(before2);
      expect(await getBatchRow(batchId)).not.toBeNull();
    }

    // Uncertain sibling (pickup started while still ready) refuses separation.
    {
      const rider = await newRider();
      const token = await mintRiderToken(rider);
      const stop1Id = await newOrder({ customerName: `${TAG}-STARTED-1` });
      const stop2Id = await newOrder({ customerName: `${TAG}-STARTED-2` });
      await assignHeld(stop1Id, rider.id);
      await assignHeld(stop2Id, rider.id);
      const batchId = await createBatch(rider.id, [stop1Id, stop2Id]);
      await patchOrder(stop1Id, {
        batch_id: batchId,
        batch_index: 1,
        rider_started_at: pastIso(1),
      });
      await patchOrder(stop2Id, { batch_id: batchId, batch_index: 2 });

      const before1 = await getOrder(stop1Id);
      const before2 = await getOrder(stop2Id);
      const res = await reportPickupIssue(token, stop2Id, rider.id);
      expect(res.success).toBe(false);
      expect(res.error).toMatch(/pickup has already started/i);
      expect(await getOrder(stop1Id)).toEqual(before1);
      expect(await getOrder(stop2Id)).toEqual(before2);
      expect(await getBatchRow(batchId)).not.toBeNull();
    }

    // More than one collected sibling refuses separation.
    {
      const rider = await newRider();
      const otherRider = await newRider();
      const token = await mintRiderToken(rider);
      const collected1 = await newOrder({
        customerName: `${TAG}-MULTI-1`,
        orderStatus: 'out_for_delivery',
        riderId: rider.id,
        pickupOtpVerifiedAt: pastIso(2),
      });
      const collected2 = await newOrder({
        customerName: `${TAG}-MULTI-2`,
        orderStatus: 'out_for_delivery',
        riderId: otherRider.id,
        pickupOtpVerifiedAt: pastIso(2),
      });
      const target = await newOrder({
        customerName: `${TAG}-MULTI-TARGET`,
        orderStatus: 'ready',
        riderId: rider.id,
      });
      const batchId = await createBatch(rider.id, [collected1, collected2, target]);
      await patchOrder(collected1, { batch_id: batchId, batch_index: 1 });
      await patchOrder(collected2, { batch_id: batchId, batch_index: 2 });
      await patchOrder(target, { batch_id: batchId, batch_index: 1 });

      const beforeTarget = await getOrder(target);
      const beforeCollected1 = await getOrder(collected1);
      const beforeCollected2 = await getOrder(collected2);
      const res = await reportPickupIssue(token, target, rider.id);
      expect(res.success).toBe(false);
      expect(res.refresh).toBe(true);
      expect(res.error).toMatch(/trip state changed/i);
      expect(await getOrder(target)).toEqual(beforeTarget);
      expect(await getOrder(collected1)).toEqual(beforeCollected1);
      expect(await getOrder(collected2)).toEqual(beforeCollected2);
      expect(await getBatchRow(batchId)).not.toBeNull();
    }

    // A delivered sibling refuses separation and keeps its delivered earnings.
    {
      const rider = await newRider();
      const token = await mintRiderToken(rider);
      const deliveredId = await newOrder({
        customerName: `${TAG}-DELIVERED-1`,
        orderStatus: 'delivered',
        riderId: rider.id,
        deliveredAt: pastIso(5),
        riderEarning: 55,
        riderBasePay: 45,
        riderReturnPay: 10,
        riderPeakPay: 0,
      });
      const targetId = await newOrder({
        customerName: `${TAG}-DELIVERED-2`,
        orderStatus: 'ready',
      });
      await assignHeld(targetId, rider.id);
      const batchId = await createBatch(rider.id, [deliveredId, targetId]);
      await patchOrder(deliveredId, { batch_id: batchId, batch_index: 1 });
      await patchOrder(targetId, { batch_id: batchId, batch_index: 2 });

      const beforeDelivered = await getOrder(deliveredId);
      const beforeTarget = await getOrder(targetId);
      const res = await reportPickupIssue(token, targetId, rider.id);
      expect(res.success).toBe(false);
      expect(res.refresh).toBe(true);
      expect(res.error).toMatch(/trip state changed/i);
      expect(await getOrder(deliveredId)).toEqual(beforeDelivered);
      expect(await getOrder(deliveredId)).toMatchObject({
        order_status: 'delivered',
        rider_earning: 55,
        rider_base_pay: 45,
        rider_return_pay: 10,
      });
      expect(await getOrder(targetId)).toEqual(beforeTarget);
      expect(await getBatchRow(batchId)).not.toBeNull();
    }

    // A cancelled sibling's earnings are never rewritten when the ready target
    // is released from the pre-pickup batch.
    {
      const rider = await newRider();
      const token = await mintRiderToken(rider);
      const cancelledId = await newOrder({
        customerName: `${TAG}-CANCELLED-1`,
        orderStatus: 'cancelled',
        riderId: rider.id,
        riderEarning: 40,
        riderBasePay: 40,
        riderReturnPay: 0,
        riderPeakPay: 0,
        cancellationStage: 3,
        cancellationRefundAmount: 120,
      });
      const targetId = await newOrder({
        customerName: `${TAG}-CANCELLED-2`,
        orderStatus: 'ready',
      });
      await assignHeld(targetId, rider.id);
      const batchId = await createBatch(rider.id, [cancelledId, targetId]);
      await patchOrder(cancelledId, { batch_id: batchId, batch_index: 1 });
      await patchOrder(targetId, { batch_id: batchId, batch_index: 2 });

      const beforeCancelled = await getOrder(cancelledId);
      const res = await reportPickupIssue(token, targetId, rider.id);
      expect(res.success, res.success ? '' : res.error).toBe(true);
      const cancelledAfter = await getOrder(cancelledId);
      expect(cancelledAfter.order_status).toBe('cancelled');
      expect(cancelledAfter.rider_earning).toBe(beforeCancelled.rider_earning);
      expect(cancelledAfter.rider_base_pay).toBe(beforeCancelled.rider_base_pay);
      expect(cancelledAfter.cancellation_stage).toBe(beforeCancelled.cancellation_stage);
      expect(cancelledAfter.cancellation_refund_amount).toBe(
        beforeCancelled.cancellation_refund_amount,
      );
      expect(cancelledAfter.batch_id).toBeNull();
      expect(cancelledAfter.batch_index).toBeNull();
      expect(await getBatchRow(batchId)).toBeNull();
    }
  });
});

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

import {
  acceptOrder,
  acceptSecondOrderOffer,
  getOffersForRider,
  rejectOffer,
  verifyRiderPickupCode,
} from '@/app/actions/riderActions.server';
import { dispatchOrder } from '@/app/actions/ownerActions';
import { cancelOrderByOwner } from '@/app/actions/ownerOrderCancelActions';
import type { SecondOrderOffer } from '@/lib/automaticBatch';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { encryptPickupOtp, hashPickupOtp } from '@/lib/pickupOtp';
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

const TAG = `IT-AUTO-BATCH-${uniqueSuffix()}`;
const PICKUP_CODE = '4821';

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

function pastIso(minutes = 5): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

async function dbNowIso(): Promise<string> {
  const { data, error } = await supabaseAdmin.rpc('db_now');
  if (error || typeof data !== 'string') {
    throw new Error(`[integration] db_now failed: ${error?.message ?? 'non-string result'}`);
  }
  return data;
}

async function touchRiderLocation(riderId: string): Promise<void> {
  const r = resto();
  const { error } = await supabaseAdmin
    .from('riders')
    .update({
      current_location: { lat: r.lat, lng: r.lng },
      location_updated_at: await dbNowIso(),
      is_online: true,
    })
    .eq('id', riderId);
  if (error) throw new Error(`[integration] touch rider location: ${error.message}`);
}

async function makeRiderLocationStale(riderId: string): Promise<void> {
  const staleAt = new Date(Date.parse(await dbNowIso()) - 2 * 60_000).toISOString();
  const { error } = await supabaseAdmin
    .from('riders')
    .update({ location_updated_at: staleAt })
    .eq('id', riderId);
  if (error) throw new Error(`[integration] stale rider location: ${error.message}`);
}

async function newRider() {
  const r = resto();
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('85'),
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
    distanceKm: 0.6,
    durationSeconds: 180,
    lat: r.lat + 0.004,
    lng: r.lng,
    prepDeadline: futureIso(30),
    etaMinutes: 30,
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

async function updateOrder(orderId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin.from('orders').update(patch).eq('id', orderId);
  if (error) throw new Error(`[integration] update order ${orderId}: ${error.message}`);
}

async function setReturnPayEnabled(enabled: boolean): Promise<void> {
  const { error } = await supabaseAdmin
    .from('app_settings')
    .update({
      rider_base_flat_upto_2_km: 20,
      rider_base_per_km_above_2: 12,
      return_pay_enabled: enabled,
      return_pay_per_km: 3,
      peak_pay_enabled: false,
      peak_pay_amount: 0,
    })
    .eq('id', 'global');
  if (error) throw new Error(`[integration] update payout settings: ${error.message}`);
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

function activeDefaults(overrides: Partial<SeedOrderInput> = {}): Partial<SeedOrderInput> {
  const r = resto();
  return {
    orderStatus: 'ready',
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
    ...overrides,
  };
}

function candidateDefaults(overrides: Partial<SeedOrderInput> = {}): Partial<SeedOrderInput> {
  const r = resto();
  return {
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
    ...overrides,
  };
}

async function setupPair(overrides?: {
  active?: Partial<SeedOrderInput>;
  candidate?: Partial<SeedOrderInput>;
  riderIsOnline?: boolean;
}) {
  const rider = await newRider();
  if (overrides?.riderIsOnline === false) {
    await supabaseAdmin.from('riders').update({ is_online: false }).eq('id', rider.id);
  }
  const activeId = await newOrder({
    riderId: rider.id,
    ...activeDefaults(overrides?.active),
  });
  const candidateId = await newOrder(candidateDefaults(overrides?.candidate));
  await touchRiderLocation(rider.id);
  const token = await mintRiderToken(rider);
  return { rider, token, activeId, candidateId };
}

async function getBatchRow(batchId: string) {
  const { data, error } = await supabaseAdmin
    .from('batches')
    .select('id, rider_id, order_ids, stop_order, trip_distance_km, created_by, status')
    .eq('id', batchId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read batch ${batchId}: ${error.message}`);
  return data as {
    id: string;
    rider_id: string | null;
    order_ids: string[] | null;
    stop_order: unknown;
    trip_distance_km: number | null;
    created_by: string | null;
    status: string | null;
  } | null;
}

async function countBatchesForRider(riderId: string): Promise<number> {
  const { count, error } = await supabaseAdmin
    .from('batches')
    .select('id', { count: 'exact', head: true })
    .eq('rider_id', riderId);
  if (error) throw new Error(`[integration] count batches: ${error.message}`);
  return count ?? 0;
}

async function batchIdsForOrderIds(orderIds: string[]): Promise<string[]> {
  const ids = new Set<string>();
  for (const id of orderIds) {
    const row = await getOrder(id);
    if (row.batch_id) ids.add(row.batch_id);
  }
  return Array.from(ids);
}

interface V2OrderSnapshotRow {
  id: string;
  restaurant_id: string | null;
  order_status: string | null;
  distance_km: number | string | null;
  duration_seconds: number | string | null;
  lat: number | string | null;
  lng: number | string | null;
  prep_deadline: string | null;
  accepted_at: string | null;
  rider_accepted_at: string | null;
  created_at: string | null;
  eta_minutes: number | string | null;
  rider_earning: number | string | null;
  rider_peak_pay: number | string | null;
}

interface V2SettingsSnapshotRow {
  rider_base_flat_upto_2_km: number | string | null;
  rider_base_per_km_above_2: number | string | null;
  return_pay_enabled: boolean | null;
  return_pay_per_km: number | string | null;
  peak_pay_enabled: boolean | null;
  peak_pay_start: string | null;
  peak_pay_end: string | null;
  peak_pay_amount: number | string | null;
}

interface V2RiderSnapshotRow {
  current_location: unknown;
  location_updated_at: string | null;
}

interface V2RpcResultRow {
  accepted: boolean;
  batch_id: string | null;
  order_ids: string[] | null;
  stop_order: unknown;
  reason: string | null;
}

const V2_ORDER_SELECT =
  'id, restaurant_id, order_status, distance_km, duration_seconds, lat, lng, prep_deadline, accepted_at, rider_accepted_at, created_at, eta_minutes, rider_earning, rider_peak_pay';
const V2_SETTINGS_SELECT =
  'rider_base_flat_upto_2_km, rider_base_per_km_above_2, return_pay_enabled, return_pay_per_km, peak_pay_enabled, peak_pay_start, peak_pay_end, peak_pay_amount';

function snapshotNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function snapshotPeakTime(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed;
}

function snapshotLocationCoordinate(location: unknown, key: 'lat' | 'lng'): number | null {
  if (!location || typeof location !== 'object' || Array.isArray(location)) return null;
  return snapshotNumber((location as Record<string, unknown>)[key]);
}

async function fetchV2OrderSnapshot(orderId: string): Promise<V2OrderSnapshotRow> {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select(V2_ORDER_SELECT)
    .eq('id', orderId)
    .single();
  if (error || !data) {
    throw new Error(`[integration] v2 order snapshot ${orderId}: ${error?.message ?? 'no row'}`);
  }
  return data as unknown as V2OrderSnapshotRow;
}

async function fetchV2SettingsSnapshot(): Promise<V2SettingsSnapshotRow | null> {
  const { data, error } = await supabaseAdmin
    .from('app_settings')
    .select(V2_SETTINGS_SELECT)
    .eq('id', 'global')
    .maybeSingle();
  if (error) throw new Error(`[integration] v2 settings snapshot: ${error.message}`);
  return (data as unknown as V2SettingsSnapshotRow | null) ?? null;
}

async function restoreV2SettingsSnapshot(row: V2SettingsSnapshotRow): Promise<void> {
  const { error } = await supabaseAdmin
    .from('app_settings')
    .update(row as unknown as Record<string, unknown>)
    .eq('id', 'global');
  if (error) throw new Error(`[integration] restore settings: ${error.message}`);
}

async function buildAcceptV2Args(
  offer: SecondOrderOffer,
  riderId: string,
  activeOrderId: string,
  candidateOrderId: string,
) {
  const active = await fetchV2OrderSnapshot(activeOrderId);
  const candidate = await fetchV2OrderSnapshot(candidateOrderId);
  const { data: riderData, error: riderError } = await supabaseAdmin
    .from('riders')
    .select('current_location, location_updated_at')
    .eq('id', riderId)
    .single();
  if (riderError || !riderData) {
    throw new Error(`[integration] v2 rider snapshot: ${riderError?.message ?? 'no row'}`);
  }
  const rider = riderData as unknown as V2RiderSnapshotRow;
  const settings = await fetchV2SettingsSnapshot();

  const legs = offer.route.legs;
  const tripDistanceKm =
    legs.riderToRestaurant.distanceKm +
    legs.restaurantToFirstStop.distanceKm +
    legs.firstStopToSecondStop.distanceKm;

  return {
    p_rider_id: riderId,
    p_active_order_id: activeOrderId,
    p_candidate_order_id: candidateOrderId,
    p_first_order_id: offer.firstOrderId,
    p_second_order_id: offer.secondOrderId,
    p_first_base_pay: offer.firstStopPayout.basePay,
    p_first_return_pay: offer.firstStopPayout.returnPay,
    p_second_base_pay: offer.secondStopPayout.basePay,
    p_second_return_pay: offer.secondStopPayout.returnPay,
    p_expected_restaurant_id: active.restaurant_id,
    p_expected_active_status: active.order_status,
    p_expected_active_distance_km: snapshotNumber(active.distance_km),
    p_expected_active_duration_seconds: snapshotNumber(active.duration_seconds),
    p_expected_active_lat: snapshotNumber(active.lat),
    p_expected_active_lng: snapshotNumber(active.lng),
    p_expected_active_prep_deadline: active.prep_deadline,
    p_expected_active_accepted_at: active.accepted_at,
    p_expected_active_rider_accepted_at: active.rider_accepted_at,
    p_expected_active_created_at: active.created_at,
    p_expected_active_eta_minutes: snapshotNumber(active.eta_minutes),
    p_expected_active_rider_earning: snapshotNumber(active.rider_earning),
    p_expected_active_rider_peak_pay: snapshotNumber(active.rider_peak_pay),
    p_expected_candidate_status: candidate.order_status,
    p_expected_candidate_distance_km: snapshotNumber(candidate.distance_km),
    p_expected_candidate_duration_seconds: snapshotNumber(candidate.duration_seconds),
    p_expected_candidate_lat: snapshotNumber(candidate.lat),
    p_expected_candidate_lng: snapshotNumber(candidate.lng),
    p_expected_candidate_prep_deadline: candidate.prep_deadline,
    p_expected_candidate_accepted_at: candidate.accepted_at,
    p_expected_candidate_created_at: candidate.created_at,
    p_expected_candidate_eta_minutes: snapshotNumber(candidate.eta_minutes),
    p_expected_candidate_rider_earning: snapshotNumber(candidate.rider_earning),
    p_expected_candidate_rider_peak_pay: snapshotNumber(candidate.rider_peak_pay),
    p_expected_rider_location_lat: snapshotLocationCoordinate(rider.current_location, 'lat'),
    p_expected_rider_location_lng: snapshotLocationCoordinate(rider.current_location, 'lng'),
    p_expected_rider_location_updated_at:
      typeof rider.location_updated_at === 'string' ? rider.location_updated_at : null,
    p_expected_base_flat_up_to_2_km: snapshotNumber(settings?.rider_base_flat_upto_2_km) ?? 20,
    p_expected_base_per_km_above_2: snapshotNumber(settings?.rider_base_per_km_above_2) ?? 12,
    p_expected_return_pay_enabled: Boolean(settings?.return_pay_enabled ?? false),
    p_expected_return_pay_per_km: snapshotNumber(settings?.return_pay_per_km) ?? 3,
    p_expected_peak_pay_enabled: Boolean(settings?.peak_pay_enabled ?? false),
    p_expected_peak_pay_start: snapshotPeakTime(settings?.peak_pay_start),
    p_expected_peak_pay_end: snapshotPeakTime(settings?.peak_pay_end),
    p_expected_peak_pay_amount: snapshotNumber(settings?.peak_pay_amount) ?? 0,
    p_trip_distance_km: Math.round(tripDistanceKm * 100) / 100,
  };
}

async function invokeAcceptV2(
  args: Awaited<ReturnType<typeof buildAcceptV2Args>>,
): Promise<V2RpcResultRow> {
  const { data, error } = await supabaseAdmin.rpc('accept_second_order_batch_v2', args);
  if (error) throw new Error(`[integration] accept_second_order_batch_v2: ${error.message}`);
  const rows = (Array.isArray(data) ? data : data ? [data] : []) as unknown as V2RpcResultRow[];
  const row = rows[0];
  if (!row) throw new Error('[integration] accept_second_order_batch_v2 returned no row');
  return row;
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

describe('Ticket #211 automatic ready-only batching and atomic second-order acceptance', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
  }, 60_000);

  afterEach(async () => {
    integrationRequest.reset();
    clearTripRouteCaches();
    clearBatchMatrixCaches();

    // Reset any payout settings mutated by a test to the baseline values.
    await setReturnPayEnabled(false).catch(() => undefined);

    const referencedBatchIds = await batchIdsForOrderIds(createdOrderIds).catch(() => []);
    for (const batchId of referencedBatchIds) {
      if (!createdBatchIds.includes(batchId)) createdBatchIds.push(batchId);
    }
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

  it('keeps first-order acceptance unchanged (including preparing) and rejects any second solo acceptance', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const preparingId = await newOrder({
      customerName: `${TAG}-PREPARING`,
      orderStatus: 'preparing',
      riderId: null,
      lat: resto().lat + 0.004,
      lng: resto().lng,
    });

    await touchRiderLocation(rider.id);
    const offersBefore = await getOffersForRider(token);
    expect(offersBefore.success).toBe(true);
    expect((offersBefore.data ?? []).some((o) => o.id === preparingId)).toBe(true);
    expect(offersBefore.secondOrderOffer ?? null).toBeNull();

    const first = await acceptOrder(token, preparingId, rider.id);
    expect(first.success, first.success ? '' : first.error).toBe(true);
    const accepted = await getOrder(preparingId);
    expect(accepted.rider_id).toBe(rider.id);
    expect(accepted.order_status).toBe('preparing');
    expect(accepted.batch_id).toBeNull();

    // One preparing active order: no second-order offer, and solo accept never assigns a second order.
    const candidateId = await newOrder({ customerName: `${TAG}-SECOND` });
    await touchRiderLocation(rider.id);
    const offersAfter = await getOffersForRider(token);
    expect(offersAfter.success).toBe(true);
    expect(offersAfter.data ?? []).toEqual([]);
    expect(offersAfter.secondOrderOffer ?? null).toBeNull();

    const secondSolo = await acceptOrder(token, candidateId, rider.id);
    expect(secondSolo.success).toBe(false);
    const candidateRow = await getOrder(candidateId);
    expect(candidateRow.rider_id).toBeNull();
    expect(candidateRow.batch_id).toBeNull();
    expect(await countBatchesForRider(rider.id)).toBe(0);
  });

  it('generates a second-order offer only for one ready, uncollected, unbatched active order and eligible candidate', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();
    const restaurantId = await resolveRestaurantId();

    const offerRes = await getOffersForRider(token);
    expect(offerRes.success).toBe(true);
    expect(offerRes.data ?? []).toEqual([]);
    expect(offerRes.secondOrderOffer?.activeOrderId).toBe(activeId);
    expect(offerRes.secondOrderOffer?.candidateOrderId).toBe(candidateId);

    const expectNoOffer = async (label: string) => {
      const res = await getOffersForRider(token);
      expect(res.success, label).toBe(true);
      expect(res.secondOrderOffer ?? null, label).toBeNull();
      expect(res.data ?? [], label).toEqual([]);
    };

    await updateOrder(candidateId, { order_status: 'preparing' });
    await expectNoOffer('candidate preparing');
    await updateOrder(candidateId, { order_status: 'ready' });

    await updateOrder(candidateId, { rapido_booked_at: new Date().toISOString() });
    await expectNoOffer('candidate Rapido booked');
    await updateOrder(candidateId, { rapido_booked_at: null });

    await updateOrder(activeId, { order_status: 'preparing' });
    await expectNoOffer('active preparing');
    await updateOrder(activeId, { order_status: 'ready' });

    await updateOrder(activeId, {
      order_status: 'out_for_delivery',
      pickup_otp_verified_at: new Date().toISOString(),
      rider_started_at: new Date().toISOString(),
    });
    await expectNoOffer('active out_for_delivery');
    await updateOrder(activeId, {
      order_status: 'ready',
      pickup_otp_verified_at: null,
      rider_started_at: null,
    });

    await updateOrder(activeId, { pickup_otp_verified_at: new Date().toISOString() });
    await expectNoOffer('active pickup already started');
    await updateOrder(activeId, { pickup_otp_verified_at: null });

    await updateOrder(candidateId, { rider_started_at: new Date().toISOString() });
    await expectNoOffer('candidate pickup already started');
    await updateOrder(candidateId, { rider_started_at: null });

    await updateOrder(candidateId, { restaurant_id: null });
    await expectNoOffer('candidate missing restaurant');
    await updateOrder(candidateId, { restaurant_id: restaurantId });

    // Closed pickup code on candidate also marks it collected/started.
    await seedPickupCode(candidateId, PICKUP_CODE);
    await supabaseAdmin
      .from('order_pickup_codes')
      .update({ closed_at: new Date().toISOString(), closed_reason: 'dispatched', closed_by: 'rider' })
      .eq('order_id', candidateId);
    await expectNoOffer('candidate pickup code closed');
    await supabaseAdmin
      .from('order_pickup_codes')
      .update({ closed_at: null, closed_reason: null, closed_by: null })
      .eq('order_id', candidateId);

    // Active order attached to a protected (partial pickup) batch stays ineligible.
    const draftBatchId = randomUUID();
    const siblingId = await newOrder({ orderStatus: 'delivered', riderId: rider.id });
    createdBatchIds.push(draftBatchId);
    await supabaseAdmin.from('batches').insert({
      id: draftBatchId,
      rider_id: rider.id,
      order_ids: [activeId, siblingId],
      stop_order: [activeId, siblingId],
      created_by: 'integration-test',
    });
    await updateOrder(activeId, { batch_id: draftBatchId, batch_index: 1 });
    await updateOrder(siblingId, { batch_id: draftBatchId, batch_index: 2 });
    await expectNoOffer('active in protected batch');
    await updateOrder(activeId, { batch_id: null, batch_index: null });
    await updateOrder(siblingId, { batch_id: null, batch_index: null });
    await supabaseAdmin.from('batches').delete().eq('id', draftBatchId);
    createdBatchIds.splice(createdBatchIds.indexOf(draftBatchId), 1);

    // Zero active orders: normal first-order offers are available, no second-order offer.
    const zeroRider = await newRider();
    const zeroToken = await mintRiderToken(zeroRider);
    await touchRiderLocation(zeroRider.id);
    const zeroRes = await getOffersForRider(zeroToken);
    expect(zeroRes.success).toBe(true);
    expect((zeroRes.data ?? []).some((o) => o.id === candidateId)).toBe(true);
    expect(zeroRes.secondOrderOffer ?? null).toBeNull();

    // Two active orders: no second-order offer.
    await updateOrder(candidateId, { rider_id: rider.id });
    await expectNoOffer('two active orders');
    await updateOrder(candidateId, { rider_id: null });

    // Fresh state still yields an offer.
    const finalRes = await getOffersForRider(token);
    expect(finalRes.secondOrderOffer?.candidateOrderId).toBe(candidateId);
  });

  it('skips batching when location is missing/stale, deadline is unknown, or route is incompatible, leaving the order independent', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();

    await makeRiderLocationStale(rider.id);
    const staleRes = await getOffersForRider(token);
    expect(staleRes.success).toBe(true);
    expect(staleRes.secondOrderOffer ?? null).toBeNull();
    expect(staleRes.data ?? []).toEqual([]);

    await supabaseAdmin.from('riders').update({ current_location: null }).eq('id', rider.id);
    const missingLocRes = await getOffersForRider(token);
    expect(missingLocRes.secondOrderOffer ?? null).toBeNull();

    await touchRiderLocation(rider.id);
    await updateOrder(candidateId, { lat: null });
    const invalidCoords = await getOffersForRider(token);
    expect(invalidCoords.secondOrderOffer ?? null).toBeNull();
    await updateOrder(candidateId, { lat: resto().lat + 0.004 });

    // Unknown deadline: neither prep_deadline nor accepted/created + eta_minutes.
    await updateOrder(activeId, { prep_deadline: null, eta_minutes: null, accepted_at: null });
    await updateOrder(candidateId, { prep_deadline: null, eta_minutes: null });
    const unknownDeadline = await getOffersForRider(token);
    expect(unknownDeadline.secondOrderOffer ?? null).toBeNull();

    // Fallback deadline uses created/accepted + stored ETA and produces an offer again.
    await updateOrder(activeId, { created_at: pastIso(2), eta_minutes: 40, accepted_at: null });
    await updateOrder(candidateId, { created_at: pastIso(2), eta_minutes: 40 });
    const fallbackDeadline = await getOffersForRider(token);
    expect(fallbackDeadline.secondOrderOffer?.candidateOrderId).toBe(candidateId);
    expect(fallbackDeadline.secondOrderOffer?.deadlines.firstOrder.source).toBe('eta_fallback');

    // Incompatible route: candidate far away (>5 min between customers).
    await updateOrder(candidateId, {
      lat: resto().lat + 0.20,
      lng: resto().lng + 0.20,
      prep_deadline: futureIso(30),
    });
    await updateOrder(activeId, {
      prep_deadline: futureIso(30),
      accepted_at: pastIso(18),
      eta_minutes: 35,
    });
    const farRes = await getOffersForRider(token);
    expect(farRes.success).toBe(true);
    expect(farRes.secondOrderOffer ?? null).toBeNull();
    expect(farRes.data ?? []).toEqual([]);

    // Neither order was batched/assigned and no batch was created.
    const activeAfter = await getOrder(activeId);
    const candidateAfter = await getOrder(candidateId);
    expect(activeAfter.batch_id).toBeNull();
    expect(candidateAfter.rider_id).toBeNull();
    expect(candidateAfter.batch_id).toBeNull();
    expect(await countBatchesForRider(rider.id)).toBe(0);
  });

  it('chooses the best compatible stop sequence deterministically for offer and pricing', async () => {
    await setReturnPayEnabled(true);
    const { token, activeId, candidateId } = await setupPair();

    const candidateFirstRes = await getOffersForRider(token);
    const candidateFirst = candidateFirstRes.secondOrderOffer;
    expect(candidateFirst?.stopOrder).toEqual([candidateId, activeId]);
    expect(candidateFirst?.firstStopPayout).toEqual({
      orderId: candidateId,
      basePay: 20,
      returnPay: 0,
      peakPay: 7,
      total: 27,
    });
    expect(candidateFirst?.secondStopPayout).toEqual({
      orderId: activeId,
      basePay: 20,
      returnPay: 4,
      peakPay: 5,
      total: 29,
    });
    expect(candidateFirst?.combinedPayout).toBe(56);
    expect(candidateFirst?.currentEarning).toBe(25);
    expect(candidateFirst?.additionalEarning).toBe(31);
    await updateOrder(candidateId, { order_status: 'cancelled' });

    // Active-first fixture: active is the nearer stop so active-first must win.
    const activeFirstPair = await setupPair({
      active: {
        lat: resto().lat + 0.004,
        distanceKm: 0.6,
        durationSeconds: 180,
        riderEarning: 25,
      },
      candidate: {
        lat: resto().lat + 0.009,
        distanceKm: 1.2,
        durationSeconds: 300,
        riderPeakPay: 7,
      },
    });
    const activeFirstRes = await getOffersForRider(activeFirstPair.token);
    const activeFirst = activeFirstRes.secondOrderOffer;
    expect(activeFirst?.stopOrder).toEqual([activeFirstPair.activeId, activeFirstPair.candidateId]);
    expect(activeFirst?.firstStopPayout.orderId).toBe(activeFirstPair.activeId);
    expect(activeFirst?.firstStopPayout.returnPay).toBe(0);
    expect(activeFirst?.firstStopPayout.total).toBe(25);
    expect(activeFirst?.secondStopPayout.orderId).toBe(activeFirstPair.candidateId);
    expect(activeFirst?.secondStopPayout.returnPay).toBe(4);
    expect(activeFirst?.secondStopPayout.total).toBe(31);
    expect(activeFirst?.combinedPayout).toBe(56);
    expect(activeFirst?.additionalEarning).toBe(31);
  });

  it('accepts atomically: creates the batch, assigns candidate, freezes stop-order payouts, preserves customer commitments and frozen peak', async () => {
    await setReturnPayEnabled(true);
    const { rider, token, activeId, candidateId } = await setupPair();

    const offerRes = await getOffersForRider(token);
    const offer = offerRes.secondOrderOffer;
    expect(offer).not.toBeNull();
    expect(offer!.stopOrder).toEqual([candidateId, activeId]);

    const activeBefore = await getOrder(activeId);
    const candidateBefore = await getOrder(candidateId);

    const accepted = await acceptSecondOrderOffer(token, rider.id, offer!);
    expect(accepted.success, accepted.success ? '' : accepted.error).toBe(true);
    expect(accepted.data?.combinedPayout).toBe(offer!.combinedPayout);
    expect(accepted.data?.currentEarning).toBe(offer!.currentEarning);
    expect(accepted.data?.additionalEarning).toBe(offer!.additionalEarning);
    expect(accepted.data?.stopOrder).toEqual(offer!.stopOrder);
    expect(accepted.data?.firstStopPayout).toEqual(offer!.firstStopPayout);
    expect(accepted.data?.secondStopPayout).toEqual(offer!.secondStopPayout);

    const batchId = accepted.data!.batchId;
    const batch = await getBatchRow(batchId);
    expect(batch).not.toBeNull();
    expect(batch?.rider_id).toBe(rider.id);
    expect(batch?.order_ids).toEqual(offer!.stopOrder);
    expect(batch?.stop_order).toEqual(offer!.stopOrder);
    expect(batch?.created_by).toBe('automatic_batch');
    expect(batch?.status).toBe('pending');
    expect(Number(batch?.trip_distance_km)).toBeGreaterThan(0);

    const activeAfter = await getOrder(activeId);
    const candidateAfter = await getOrder(candidateId);

    // Batch membership, stop indexes, assignment and payouts follow the chosen stop order.
    expect(activeAfter.batch_id).toBe(batchId);
    expect(activeAfter.batch_index).toBe(2);
    expect(candidateAfter.batch_id).toBe(batchId);
    expect(candidateAfter.batch_index).toBe(1);
    expect(candidateAfter.rider_id).toBe(rider.id);
    expect(candidateAfter.rider_accepted_at).toBeTruthy();

    expect(candidateAfter.rider_base_pay).toBe(offer!.firstStopPayout.basePay);
    expect(candidateAfter.rider_return_pay).toBe(offer!.firstStopPayout.returnPay);
    expect(candidateAfter.rider_peak_pay).toBe(offer!.firstStopPayout.peakPay);
    expect(candidateAfter.rider_earning).toBe(offer!.firstStopPayout.total);
    expect(activeAfter.rider_base_pay).toBe(offer!.secondStopPayout.basePay);
    expect(activeAfter.rider_return_pay).toBe(offer!.secondStopPayout.returnPay);
    expect(activeAfter.rider_peak_pay).toBe(offer!.secondStopPayout.peakPay);
    expect(activeAfter.rider_earning).toBe(offer!.secondStopPayout.total);

    // Displayed payout equals accepted payout (both DB rows and response).
    expect(Number(activeAfter.rider_earning) + Number(candidateAfter.rider_earning)).toBe(
      offer!.combinedPayout,
    );
    expect(candidateAfter.rider_earning).toBe(27);
    expect(activeAfter.rider_earning).toBe(29);
    expect(activeAfter.rider_return_pay).toBe(4);
    expect(candidateAfter.rider_return_pay).toBe(0);

    // Original customer commitments/ETA/duration/timestamps/frozen peak are untouched.
    for (const field of [
      'accepted_at',
      'prep_deadline',
      'eta_minutes',
      'eta_last_updated',
      'duration_seconds',
      'distance_km',
      'food_ready_at',
      'rider_peak_pay',
      'created_at',
      'rider_accepted_at',
    ] as const) {
      expect(activeAfter[field], `active ${field}`).toEqual(activeBefore[field]);
    }
    for (const field of [
      'accepted_at',
      'prep_deadline',
      'eta_minutes',
      'eta_last_updated',
      'duration_seconds',
      'distance_km',
      'food_ready_at',
      'rider_peak_pay',
      'created_at',
    ] as const) {
      expect(candidateAfter[field], `candidate ${field}`).toEqual(candidateBefore[field]);
    }

    // Two active orders now: no more second-order offers.
    const afterOffers = await getOffersForRider(token);
    expect(afterOffers.data ?? []).toEqual([]);
    expect(afterOffers.secondOrderOffer ?? null).toBeNull();

    // Replaying the accepted offer is rejected; no duplicate batch or payout.
    const replay = await acceptSecondOrderOffer(token, rider.id, offer!);
    expect(replay.success).toBe(false);
    expect(replay.refresh).toBe(true);
    expect(await countBatchesForRider(rider.id)).toBe(1);
    const activeReplay = await getOrder(activeId);
    const candidateReplay = await getOrder(candidateId);
    expect(activeReplay.batch_id).toBe(batchId);
    expect(candidateReplay.batch_id).toBe(batchId);
    expect(activeReplay.rider_earning).toBe(29);
    expect(candidateReplay.rider_earning).toBe(27);
  });

  it('rejects a stale offer after payout settings or order state change and never falls back to solo acceptance', async () => {
    await setReturnPayEnabled(true);
    const { rider, token, activeId, candidateId } = await setupPair();

    const offerRes = await getOffersForRider(token);
    const offer = offerRes.secondOrderOffer!;
    expect(offer).not.toBeNull();

    // Changed payout config: quote no longer matches.
    const { error: settingError } = await supabaseAdmin
      .from('app_settings')
      .update({ rider_base_flat_upto_2_km: 22 })
      .eq('id', 'global');
    if (settingError) throw new Error(settingError.message);
    const changedPayout = await acceptSecondOrderOffer(token, rider.id, offer);
    expect(changedPayout.success).toBe(false);
    expect(changedPayout.code).toBe('CHANGED_PAYOUT');
    expect(changedPayout.refresh).toBe(true);
    expect((await getOrder(candidateId)).rider_id).toBeNull();
    expect((await getOrder(activeId)).batch_id).toBeNull();
    expect(await countBatchesForRider(rider.id)).toBe(0);

    // Restore settings and regenerate an offer for state-change checks.
    await setReturnPayEnabled(true);
    const refreshed = await getOffersForRider(token);
    const freshOffer = refreshed.secondOrderOffer!;
    expect(freshOffer).not.toBeNull();

    // Route/order data change invalidates the displayed offer.
    await updateOrder(candidateId, { distance_km: 3.5 });
    const staleRoute = await acceptSecondOrderOffer(token, rider.id, freshOffer);
    expect(staleRoute.success).toBe(false);
    expect(staleRoute.code).toBe('STALE_OFFER');
    expect(staleRoute.refresh).toBe(true);
    expect((await getOrder(candidateId)).rider_id).toBeNull();
    expect(await countBatchesForRider(rider.id)).toBe(0);
    await updateOrder(candidateId, { distance_km: 0.6 });

    // Active order cancelled after the offer: stale offer rejected, no fallback solo assignment.
    const offer2 = (await getOffersForRider(token)).secondOrderOffer!;
    expect(offer2).not.toBeNull();
    await updateOrder(activeId, { order_status: 'cancelled' });
    const staleCancelled = await acceptSecondOrderOffer(token, rider.id, offer2);
    expect(staleCancelled.success).toBe(false);
    expect(staleCancelled.code).toBe('STALE_OFFER');
    expect((await getOrder(candidateId)).rider_id).toBeNull();
    expect(await countBatchesForRider(rider.id)).toBe(0);

    // Active order reassigned to another rider before acceptance: stale offer rejected.
    await updateOrder(activeId, { order_status: 'ready' });
    const otherRider = await newRider();
    const offer3 = (await getOffersForRider(token)).secondOrderOffer!;
    expect(offer3).not.toBeNull();
    await updateOrder(activeId, { rider_id: otherRider.id });
    const staleReassigned = await acceptSecondOrderOffer(token, rider.id, offer3);
    expect(staleReassigned.success).toBe(false);
    expect(staleReassigned.code).toBe('STALE_OFFER');
    expect((await getOrder(candidateId)).rider_id).toBeNull();
    expect(await countBatchesForRider(rider.id)).toBe(0);
    await updateOrder(candidateId, { order_status: 'cancelled' });

    // Candidate taken by another rider: stale offer rejected, candidate stays with the other rider.
    const { rider: riderB, token: tokenB, activeId: activeB, candidateId: candidateB } = await setupPair();
    const offerB = (await getOffersForRider(tokenB)).secondOrderOffer!;
    expect(offerB).not.toBeNull();
    expect(offerB.candidateOrderId).toBe(candidateB);
    const soloRider = await newRider();
    const soloToken = await mintRiderToken(soloRider);
    const soloAccept = await acceptOrder(soloToken, candidateB, soloRider.id);
    expect(soloAccept.success, soloAccept.success ? '' : soloAccept.error).toBe(true);

    const staleTaken = await acceptSecondOrderOffer(tokenB, riderB.id, offerB);
    expect(staleTaken.success).toBe(false);
    expect(staleTaken.code).toBe('STALE_OFFER');
    expect((await getOrder(candidateB)).rider_id).toBe(soloRider.id);
    expect((await getOrder(activeB)).batch_id).toBeNull();
    expect(await countBatchesForRider(riderB.id)).toBe(0);
  });

  it('rejects v2 RPC snapshot drift and stale rider location at commit without any writes', async () => {
    await setReturnPayEnabled(false);
    const settingsBaseline = await fetchV2SettingsSnapshot();
    if (!settingsBaseline) throw new Error('[integration] missing global settings row');
    const { rider, token, activeId, candidateId } = await setupPair();
    const activeBefore = await getOrder(activeId);
    const candidateBefore = await getOrder(candidateId);

    const freshSnapshotArgs = async () => {
      await touchRiderLocation(rider.id);
      const offerRes = await getOffersForRider(token);
      expect(offerRes.success, offerRes.success ? '' : offerRes.error).toBe(true);
      const offer = offerRes.secondOrderOffer;
      if (!offer) throw new Error('[integration] expected second-order offer');
      return buildAcceptV2Args(offer, rider.id, activeId, candidateId);
    };

    const expectNoWrites = async (label: string, expectedActiveStatus = 'ready') => {
      const activeAfter = await getOrder(activeId);
      const candidateAfter = await getOrder(candidateId);
      expect(activeAfter.order_status, `${label}: active status`).toBe(expectedActiveStatus);
      expect(activeAfter.batch_id, `${label}: active batch`).toBeNull();
      expect(activeAfter.batch_index, `${label}: active batch index`).toBeNull();
      expect(activeAfter.rider_earning, `${label}: active earning`).toBe(activeBefore.rider_earning);
      expect(candidateAfter.rider_id, `${label}: candidate rider`).toBeNull();
      expect(candidateAfter.batch_id, `${label}: candidate batch`).toBeNull();
      expect(candidateAfter.batch_index, `${label}: candidate batch index`).toBeNull();
      expect(candidateAfter.rider_earning, `${label}: candidate earning`).toBeNull();
      expect(await countBatchesForRider(rider.id), `${label}: batch count`).toBe(0);
    };

    const settingsArgs = await freshSnapshotArgs();
    const { error: settingsError } = await supabaseAdmin
      .from('app_settings')
      .update({ rider_base_flat_upto_2_km: 22 })
      .eq('id', 'global');
    if (settingsError) throw new Error(settingsError.message);
    let row = await invokeAcceptV2(settingsArgs);
    expect(row.accepted).toBe(false);
    expect(row.reason).toBe('stale_offer');
    await expectNoWrites('settings changed');
    await restoreV2SettingsSnapshot(settingsBaseline);

    const routeArgs = await freshSnapshotArgs();
    await updateOrder(candidateId, { distance_km: 3.5 });
    row = await invokeAcceptV2(routeArgs);
    expect(row.accepted).toBe(false);
    expect(row.reason).toBe('stale_offer');
    await expectNoWrites('route changed');
    await updateOrder(candidateId, { distance_km: candidateBefore.distance_km });

    const deadlineArgs = await freshSnapshotArgs();
    await updateOrder(candidateId, { prep_deadline: futureIso(60) });
    row = await invokeAcceptV2(deadlineArgs);
    expect(row.accepted).toBe(false);
    expect(row.reason).toBe('stale_offer');
    await expectNoWrites('deadline changed');
    await updateOrder(candidateId, { prep_deadline: candidateBefore.prep_deadline });

    const peakArgs = await freshSnapshotArgs();
    await updateOrder(activeId, { rider_peak_pay: 9 });
    row = await invokeAcceptV2(peakArgs);
    expect(row.accepted).toBe(false);
    expect(row.reason).toBe('stale_offer');
    await expectNoWrites('peak changed');
    await updateOrder(activeId, { rider_peak_pay: activeBefore.rider_peak_pay });

    const statusArgs = await freshSnapshotArgs();
    await updateOrder(activeId, { order_status: 'preparing' });
    row = await invokeAcceptV2(statusArgs);
    expect(row.accepted).toBe(false);
    expect(row.reason).toBe('stale_offer');
    await expectNoWrites('status changed', 'preparing');
    await updateOrder(activeId, { order_status: activeBefore.order_status });

    if (!activeBefore.rider_accepted_at) throw new Error('[integration] missing rider_accepted_at');
    const timestampArgs = await freshSnapshotArgs();
    await updateOrder(activeId, {
      rider_accepted_at: new Date(Date.parse(activeBefore.rider_accepted_at) + 1000).toISOString(),
    });
    row = await invokeAcceptV2(timestampArgs);
    expect(row.accepted).toBe(false);
    expect(row.reason).toBe('stale_offer');
    await expectNoWrites('timestamp changed');
    await updateOrder(activeId, { rider_accepted_at: activeBefore.rider_accepted_at });

    const locationArgs = await freshSnapshotArgs();
    if (!locationArgs.p_expected_rider_location_updated_at) {
      throw new Error('[integration] missing location timestamp');
    }
    await supabaseAdmin
      .from('riders')
      .update({
        location_updated_at: new Date(
          Date.parse(locationArgs.p_expected_rider_location_updated_at) - 1000,
        ).toISOString(),
      })
      .eq('id', rider.id);
    row = await invokeAcceptV2(locationArgs);
    expect(row.accepted).toBe(false);
    expect(row.reason).toBe('stale_location');
    await expectNoWrites('location changed');

    const agedArgs = await freshSnapshotArgs();
    const agedAt = new Date(Date.parse(await dbNowIso()) - 61_000).toISOString();
    await supabaseAdmin
      .from('riders')
      .update({ location_updated_at: agedAt })
      .eq('id', rider.id);
    row = await invokeAcceptV2({ ...agedArgs, p_expected_rider_location_updated_at: agedAt });
    expect(row.accepted).toBe(false);
    expect(row.reason).toBe('stale_location');
    await expectNoWrites('location aged');

    const futureArgs = await freshSnapshotArgs();
    const futureAt = new Date(Date.parse(await dbNowIso()) + 5_000).toISOString();
    await supabaseAdmin
      .from('riders')
      .update({ location_updated_at: futureAt })
      .eq('id', rider.id);
    row = await invokeAcceptV2({ ...futureArgs, p_expected_rider_location_updated_at: futureAt });
    expect(row.accepted).toBe(false);
    expect(row.reason).toBe('stale_location');
    await expectNoWrites('location future');

    const successArgs = await freshSnapshotArgs();
    row = await invokeAcceptV2(successArgs);
    expect(row.accepted, row.reason ?? '').toBe(true);
    expect(row.batch_id).toBeTruthy();
    const activeAfter = await getOrder(activeId);
    const candidateAfter = await getOrder(candidateId);
    expect(candidateAfter.rider_id).toBe(rider.id);
    expect(candidateAfter.batch_id).toBe(row.batch_id);
    expect(activeAfter.batch_id).toBe(row.batch_id);
    expect(await countBatchesForRider(rider.id)).toBe(1);
  });

  it('decline suppresses the offer for the current trip without reserving it; other eligible riders can still receive it', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();

    const rider2 = await newRider();
    const active2Id = await newOrder({
      riderId: rider2.id,
      ...activeDefaults({
        lat: resto().lat + 0.011,
      }),
    });
    await touchRiderLocation(rider2.id);
    const token2 = await mintRiderToken(rider2);

    // Both riders can see the same unassigned candidate (pending offers do not reserve).
    const offer1 = (await getOffersForRider(token)).secondOrderOffer;
    const offer2 = (await getOffersForRider(token2)).secondOrderOffer;
    expect(offer1?.candidateOrderId).toBe(candidateId);
    expect(offer2?.candidateOrderId).toBe(candidateId);

    const declined = await rejectOffer(token, candidateId);
    expect(declined.success).toBe(true);

    const afterDecline = await getOffersForRider(token);
    expect(afterDecline.success).toBe(true);
    expect(afterDecline.secondOrderOffer ?? null).toBeNull();
    expect(afterDecline.data ?? []).toEqual([]);
    expect((await getOrder(candidateId)).rider_id).toBeNull();

    const staleDeclineAccept = await acceptSecondOrderOffer(token, rider.id, offer1!);
    expect(staleDeclineAccept.success).toBe(false);
    expect(await countBatchesForRider(rider.id)).toBe(0);
    expect((await getOrder(candidateId)).rider_id).toBeNull();

    const otherRiderOffer = await getOffersForRider(token2);
    expect(otherRiderOffer.secondOrderOffer?.candidateOrderId).toBe(candidateId);

    // Suppression is scoped to the rider's current trip (rejection at/after trip start).
    const activeRow = await getOrder(activeId);
    const tripStartMs = Date.parse(activeRow.rider_accepted_at!);
    await supabaseAdmin
      .from('rider_offer_rejections')
      .update({ rejected_at: new Date(tripStartMs - 60_000).toISOString() })
      .eq('rider_id', rider.id)
      .eq('order_id', candidateId);
    await touchRiderLocation(rider.id);
    const newTripOffer = await getOffersForRider(token);
    expect(newTripOffer.secondOrderOffer?.candidateOrderId).toBe(candidateId);
    expect(active2Id).toBeTruthy();
  });

  it('resolves concurrent same-rider solo/second-order acceptance with one batch and no duplicate payout', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();
    const offer = (await getOffersForRider(token)).secondOrderOffer!;
    expect(offer).not.toBeNull();

    const [soloResult, secondResultA, secondResultB] = await Promise.all([
      acceptOrder(token, candidateId, rider.id),
      acceptSecondOrderOffer(token, rider.id, offer),
      acceptSecondOrderOffer(token, rider.id, offer),
    ]);

    const successes = [soloResult.success, secondResultA.success, secondResultB.success].filter(Boolean);
    expect(successes).toHaveLength(1);
    expect(soloResult.success).toBe(false);
    expect([secondResultA.success, secondResultB.success].filter(Boolean)).toHaveLength(1);

    const candidateAfter = await getOrder(candidateId);
    const activeAfter = await getOrder(activeId);
    expect(candidateAfter.rider_id).toBe(rider.id);
    expect(activeAfter.batch_id).toBeTruthy();
    expect(candidateAfter.batch_id).toBe(activeAfter.batch_id);
    expect(await countBatchesForRider(rider.id)).toBe(1);
    expect(candidateAfter.rider_earning).not.toBeNull();
    expect(activeAfter.rider_earning).not.toBeNull();
    expect(Number(candidateAfter.rider_earning) + Number(activeAfter.rider_earning)).toBe(
      offer.combinedPayout,
    );
  });

  it('resolves two riders racing for the same candidate with one winner and no duplicate assignment', async () => {
    const rider1 = await newRider();
    const active1 = await newOrder({ riderId: rider1.id, ...activeDefaults() });
    const rider2 = await newRider();
    const active2 = await newOrder({
      riderId: rider2.id,
      ...activeDefaults({ lat: resto().lat + 0.011 }),
    });
    const candidateId = await newOrder(candidateDefaults());
    await touchRiderLocation(rider1.id);
    await touchRiderLocation(rider2.id);
    const token1 = await mintRiderToken(rider1);
    const token2 = await mintRiderToken(rider2);

    const offer1 = (await getOffersForRider(token1)).secondOrderOffer!;
    const offer2 = (await getOffersForRider(token2)).secondOrderOffer!;
    expect(offer1?.candidateOrderId).toBe(candidateId);
    expect(offer2?.candidateOrderId).toBe(candidateId);

    const [res1, res2] = await Promise.all([
      acceptSecondOrderOffer(token1, rider1.id, offer1),
      acceptSecondOrderOffer(token2, rider2.id, offer2),
    ]);

    expect([res1.success, res2.success].filter(Boolean)).toHaveLength(1);
    const winner = res1.success
      ? { rider: rider1, activeId: active1, result: res1 }
      : { rider: rider2, activeId: active2, result: res2 };
    const loserActiveId = res1.success ? active2 : active1;
    const loserRiderId = res1.success ? rider2.id : rider1.id;

    const candidateAfter = await getOrder(candidateId);
    expect(candidateAfter.rider_id).toBe(winner.rider.id);
    expect(candidateAfter.batch_id).toBe(winner.result.data!.batchId);
    const winnerActive = await getOrder(winner.activeId);
    expect(winnerActive.batch_id).toBe(winner.result.data!.batchId);
    const loserActive = await getOrder(loserActiveId);
    expect(loserActive.batch_id).toBeNull();
    expect(await countBatchesForRider(winner.rider.id)).toBe(1);
    expect(await countBatchesForRider(loserRiderId)).toBe(0);
    const failed = res1.success ? res2 : res1;
    expect(failed.code).toBe('STALE_OFFER');
  });

  it('serializes acceptance against pickup starting and never leaves a partial batch', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();
    await seedPickupCode(activeId, PICKUP_CODE);
    const offer = (await getOffersForRider(token)).secondOrderOffer!;
    expect(offer).not.toBeNull();

    const [acceptRes, pickupRes] = await Promise.all([
      acceptSecondOrderOffer(token, rider.id, offer),
      verifyRiderPickupCode(token, activeId, rider.id, PICKUP_CODE),
    ]);

    expect(pickupRes.success, pickupRes.success ? '' : pickupRes.error).toBe(true);
    const activeAfter = await getOrder(activeId);
    const candidateAfter = await getOrder(candidateId);
    expect(activeAfter.order_status).toBe('out_for_delivery');
    expect(activeAfter.pickup_otp_verified_at).toBeTruthy();

    if (acceptRes.success) {
      expect(activeAfter.batch_id).toBe(acceptRes.data!.batchId);
      expect(candidateAfter.batch_id).toBe(acceptRes.data!.batchId);
      expect(candidateAfter.rider_id).toBe(rider.id);
      expect(candidateAfter.order_status).toBe('ready');
      expect(candidateAfter.pickup_otp_verified_at).toBeNull();
      expect(candidateAfter.rider_earning).toBe(offer.firstStopPayout.total);
      expect(activeAfter.rider_earning).toBe(offer.secondStopPayout.total);
      expect(await countBatchesForRider(rider.id)).toBe(1);
    } else {
      expect(activeAfter.batch_id).toBeNull();
      expect(candidateAfter.batch_id).toBeNull();
      expect(candidateAfter.rider_id).toBeNull();
      expect(await countBatchesForRider(rider.id)).toBe(0);
    }
  });

  it('serializes acceptance against owner dispatch and never leaves a partial batch', async () => {
    await signInAdmin();
    const { rider, token, activeId, candidateId } = await setupPair();
    const offer = (await getOffersForRider(token)).secondOrderOffer!;
    expect(offer).not.toBeNull();

    const [acceptRes, dispatchRes] = await Promise.all([
      acceptSecondOrderOffer(token, rider.id, offer),
      dispatchOrder(activeId),
    ]);

    expect(dispatchRes.success, dispatchRes.success ? '' : dispatchRes.error).toBe(true);
    const activeAfter = await getOrder(activeId);
    const candidateAfter = await getOrder(candidateId);
    expect(activeAfter.order_status).toBe('out_for_delivery');
    if (acceptRes.success) {
      expect(activeAfter.batch_id).toBe(acceptRes.data!.batchId);
      expect(candidateAfter.batch_id).toBe(acceptRes.data!.batchId);
      expect(candidateAfter.rider_id).toBe(rider.id);
      expect(await countBatchesForRider(rider.id)).toBe(1);
    } else {
      expect(activeAfter.batch_id).toBeNull();
      expect(candidateAfter.batch_id).toBeNull();
      expect(candidateAfter.rider_id).toBeNull();
      expect(await countBatchesForRider(rider.id)).toBe(0);
    }
  });

  it('serializes acceptance against owner cancellation with no duplicate assignment or payout', async () => {
    await signInAdmin();
    const { rider, token, activeId, candidateId } = await setupPair();
    const offer = (await getOffersForRider(token)).secondOrderOffer!;
    expect(offer).not.toBeNull();

    const [acceptRes, cancelRes] = await Promise.all([
      acceptSecondOrderOffer(token, rider.id, offer),
      cancelOrderByOwner(activeId, 'Integration concurrent cancellation'),
    ]);

    expect(cancelRes.success, cancelRes.success ? '' : cancelRes.error).toBe(true);
    const activeAfter = await getOrder(activeId);
    const candidateAfter = await getOrder(candidateId);
    expect(activeAfter.order_status).toBe('cancelled');

    if (acceptRes.success) {
      // Cancellation dissolves the batch but keeps the survivor as a solo assignment.
      expect(candidateAfter.rider_id).toBe(rider.id);
      expect(candidateAfter.batch_id).toBeNull();
      expect(activeAfter.batch_id).toBeNull();
      expect(await countBatchesForRider(rider.id)).toBe(0);
    } else {
      expect(candidateAfter.rider_id).toBeNull();
      expect(candidateAfter.batch_id).toBeNull();
      expect(await countBatchesForRider(rider.id)).toBe(0);
    }
  });
});

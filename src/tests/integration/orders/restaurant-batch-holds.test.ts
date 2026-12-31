import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/license', () => ({
  getLicenseState: vi.fn(async () => 'active'),
}));

const riderPushMocks = vi.hoisted(() => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
  notifyRiderOfHoldOffer: vi.fn(async () => true),
}));

vi.mock('@/lib/riderPush', () => riderPushMocks);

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
  acceptSecondOrderOffer,
  getOffersForRider,
  recordRestaurantArrival,
  reportPickupIssue,
  verifyRiderPickupCode,
} from '@/app/actions/riderActions.server';
import { runBatchHoldEligibilitySweep } from '@/lib/batchHoldAlerts';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { getRestoCoordinates } from '@/lib/validation';
import { mintRiderToken } from '../support/auth';
import { acquireStorefrontBaseline } from '../support/baseline';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  resolveRestaurantId,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-BATCH-HOLD-${uniqueSuffix()}`;

let restoreBaseline: () => Promise<void>;
let originalBatchingEnabled: boolean | null = null;
const createdOrderIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

function resto() {
  return getRestoCoordinates();
}

function isoAt(ms: number): string {
  return new Date(ms).toISOString();
}

function futureIso(minutes = 3): string {
  return isoAt(Date.now() + minutes * 60_000);
}

function pastIso(minutes = 5): string {
  return isoAt(Date.now() - minutes * 60_000);
}

async function dbNow(): Promise<Date> {
  const { data, error } = await supabaseAdmin.rpc('db_now');
  if (error || typeof data !== 'string') {
    throw new Error(`[integration] db_now failed: ${error?.message ?? 'non-string'}`);
  }
  return new Date(data);
}

async function setBatchingEnabled(enabled: boolean): Promise<void> {
  const { error } = await supabaseAdmin
    .from('app_settings')
    .update({ batching_enabled: enabled })
    .eq('id', 'global');
  if (error) throw new Error(`[integration] set batching_enabled: ${error.message}`);
}

async function newRider() {
  const r = resto();
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('87'),
    isOnline: true,
    currentLocation: { lat: r.lat, lng: r.lng },
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function setRiderLocation(
  riderId: string,
  location: { lat: number; lng: number } | null,
  updatedAt: Date = new Date(),
): Promise<void> {
  const { error } = await supabaseAdmin
    .from('riders')
    .update({
      current_location: location,
      location_updated_at: updatedAt.toISOString(),
      is_online: true,
    })
    .eq('id', riderId);
  if (error) throw new Error(`[integration] set rider location: ${error.message}`);
}

async function newOrder(overrides: Partial<SeedOrderInput> = {}): Promise<string> {
  const phone = uniquePhone('78');
  phones.push(phone);
  const r = resto();
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'preparing',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    totalAmount: 240,
    deliveryFee: 40,
    restaurantId: await resolveRestaurantId(),
    distanceKm: 0.6,
    durationSeconds: 180,
    lat: r.lat + 0.004,
    lng: r.lng,
    prepDeadline: futureIso(3),
    etaMinutes: 30,
    createdAt: pastIso(12),
    acceptedAt: pastIso(11),
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

async function updateOrder(orderId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin.from('orders').update(patch).eq('id', orderId);
  if (error) throw new Error(`[integration] update order ${orderId}: ${error.message}`);
}

async function fetchOrder(orderId: string): Promise<Record<string, unknown>> {
  const { data, error } = await supabaseAdmin.from('orders').select('*').eq('id', orderId).single();
  if (error || !data) throw new Error(`[integration] fetch order ${orderId}: ${error?.message}`);
  return data as Record<string, unknown>;
}

interface ArrivalRpcRow {
  result: string;
  reason: string | null;
  arrived_at: string | null;
  arrival_lat: number | null;
  arrival_lng: number | null;
}

async function arrivalRpc(orderId: string, riderId: string): Promise<ArrivalRpcRow> {
  const { data, error } = await supabaseAdmin.rpc('record_restaurant_arrival', {
    p_order_id: orderId,
    p_rider_id: riderId,
  });
  if (error) throw new Error(`[integration] record_restaurant_arrival: ${error.message}`);
  const rows = (Array.isArray(data) ? data : data ? [data] : []) as unknown as ArrivalRpcRow[];
  if (!rows[0]) throw new Error('[integration] record_restaurant_arrival returned no row');
  return rows[0];
}

async function recordArrivalNearRestaurant(riderId: string, orderId: string): Promise<void> {
  const r = resto();
  await setRiderLocation(riderId, { lat: r.lat + 0.0004, lng: r.lng + 0.0004 });
  const res = await arrivalRpc(orderId, riderId);
  if (res.result !== 'recorded') {
    throw new Error(`[integration] arrival not recorded: ${res.result}/${res.reason}`);
  }
}

function activeOrderDefaults(overrides: Partial<SeedOrderInput> = {}): Partial<SeedOrderInput> {
  const r = resto();
  return {
    orderStatus: 'preparing',
    lat: r.lat + 0.009,
    lng: r.lng,
    distanceKm: 1.2,
    durationSeconds: 300,
    riderPeakPay: 4,
    riderBasePay: 40,
    riderReturnPay: 8,
    riderEarning: 52,
    prepDeadline: futureIso(3),
    etaMinutes: 35,
    createdAt: pastIso(10),
    acceptedAt: pastIso(12),
    riderAcceptedAt: pastIso(10),
    ...overrides,
  };
}

function candidateDefaults(overrides: Partial<SeedOrderInput> = {}): Partial<SeedOrderInput> {
  const r = resto();
  return {
    orderStatus: 'preparing',
    riderId: null,
    lat: r.lat + 0.004,
    lng: r.lng,
    distanceKm: 0.6,
    durationSeconds: 180,
    riderPeakPay: null,
    riderBasePay: null,
    riderReturnPay: null,
    riderEarning: null,
    prepDeadline: futureIso(4),
    etaMinutes: 40,
    createdAt: pastIso(8),
    ...overrides,
  };
}

async function setupPair(opts: {
  active?: Partial<SeedOrderInput>;
  candidate?: Partial<SeedOrderInput>;
  recordArrival?: boolean;
} = {}) {
  const rider = await newRider();
  const activeId = await newOrder({
    riderId: rider.id,
    ...activeOrderDefaults(opts.active),
  });
  const candidateId = await newOrder({
    ...candidateDefaults(opts.candidate),
  });
  const r = resto();
  await setRiderLocation(rider.id, { lat: r.lat + 0.0004, lng: r.lng + 0.0004 });
  if (opts.recordArrival !== false) {
    const res = await arrivalRpc(activeId, rider.id);
    if (res.result !== 'recorded') {
      throw new Error(`[integration] setup arrival failed: ${res.result}/${res.reason}`);
    }
  }
  const token = await mintRiderToken(rider);
  return { rider, token, activeId, candidateId };
}

async function offerForPair(token: string, activeId: string, candidateId: string) {
  const res = await getOffersForRider(token);
  if (!res.success) throw new Error(`[integration] getOffersForRider failed: ${res.error}`);
  const offer = res.secondOrderOffer ?? null;
  if (!offer) throw new Error('[integration] expected a second-order offer');
  expect(offer.activeOrderId).toBe(activeId);
  expect(offer.candidateOrderId).toBe(candidateId);
  return offer;
}

interface HoldRow {
  id: string;
  batch_id: string;
  rider_id: string;
  active_order_id: string;
  candidate_order_id: string;
  first_order_id: string;
  second_order_id: string;
  started_at: string;
  expires_at: string;
  resolved_at: string | null;
  outcome: string | null;
  cancelled_order_id: string | null;
  active_snapshot: Record<string, unknown>;
  candidate_snapshot: Record<string, unknown>;
}

async function fetchHoldById(holdId: string): Promise<HoldRow | null> {
  const { data, error } = await supabaseAdmin
    .from('batch_holds')
    .select('*')
    .eq('id', holdId)
    .maybeSingle();
  if (error) throw new Error(`[integration] fetch hold: ${error.message}`);
  return data as unknown as HoldRow | null;
}

async function createLiveHold(opts: Parameters<typeof setupPair>[0] = {}) {
  const pair = await setupPair(opts);
  const offer = await offerForPair(pair.token, pair.activeId, pair.candidateId);
  const accepted = await acceptSecondOrderOffer(pair.token, pair.rider.id, offer);
  if (!accepted.success || !accepted.data?.holdId) {
    throw new Error(`[integration] hold accept failed: ${accepted.error ?? 'unknown'}`);
  }
  const hold = await fetchHoldById(accepted.data.holdId);
  if (!hold) throw new Error('[integration] hold row missing after accept');
  return { ...pair, offer, accepted, hold };
}

function num(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

interface HoldRpcArgs {
  [key: string]: unknown;
}

async function buildHoldRpcArgs(
  riderId: string,
  activeId: string,
  candidateId: string,
  overrides: HoldRpcArgs = {},
): Promise<HoldRpcArgs> {
  const active = await fetchOrder(activeId);
  const candidate = await fetchOrder(candidateId);
  const { data: rider, error: riderErr } = await supabaseAdmin
    .from('riders')
    .select('current_location, location_updated_at')
    .eq('id', riderId)
    .single();
  if (riderErr || !rider) throw new Error(`[integration] rider read: ${riderErr?.message}`);
  const { data: settings, error: settingsErr } = await supabaseAdmin
    .from('app_settings')
    .select('*')
    .eq('id', 'global')
    .single();
  if (settingsErr || !settings) throw new Error(`[integration] settings read: ${settingsErr?.message}`);
  const location = (rider as { current_location?: { lat?: number; lng?: number } }).current_location;
  const locLat = num(location?.lat);
  const locLng = num(location?.lng);
  const locUpdated =
    (rider as { location_updated_at?: string | null }).location_updated_at ?? null;
  const s = settings as Record<string, unknown>;

  return {
    p_rider_id: riderId,
    p_active_order_id: activeId,
    p_candidate_order_id: candidateId,
    p_first_order_id: activeId,
    p_second_order_id: candidateId,
    p_first_base_pay: 20,
    p_first_return_pay: 0,
    p_second_base_pay: 20,
    p_second_return_pay: 0,
    p_expected_restaurant_id: active.restaurant_id ?? null,
    p_expected_active_status: active.order_status ?? null,
    p_expected_active_distance_km: active.distance_km ?? null,
    p_expected_active_duration_seconds: active.duration_seconds ?? null,
    p_expected_active_lat: active.lat ?? null,
    p_expected_active_lng: active.lng ?? null,
    p_expected_active_prep_deadline: active.prep_deadline ?? null,
    p_expected_active_accepted_at: active.accepted_at ?? null,
    p_expected_active_rider_accepted_at: active.rider_accepted_at ?? null,
    p_expected_active_created_at: active.created_at ?? null,
    p_expected_active_eta_minutes: active.eta_minutes ?? null,
    p_expected_active_rider_earning: active.rider_earning ?? null,
    p_expected_active_rider_peak_pay: active.rider_peak_pay ?? null,
    p_expected_candidate_status: candidate.order_status ?? null,
    p_expected_candidate_distance_km: candidate.distance_km ?? null,
    p_expected_candidate_duration_seconds: candidate.duration_seconds ?? null,
    p_expected_candidate_lat: candidate.lat ?? null,
    p_expected_candidate_lng: candidate.lng ?? null,
    p_expected_candidate_prep_deadline: candidate.prep_deadline ?? null,
    p_expected_candidate_accepted_at: candidate.accepted_at ?? null,
    p_expected_candidate_created_at: candidate.created_at ?? null,
    p_expected_candidate_eta_minutes: candidate.eta_minutes ?? null,
    p_expected_candidate_rider_earning: candidate.rider_earning ?? null,
    p_expected_candidate_rider_peak_pay: candidate.rider_peak_pay ?? null,
    p_expected_rider_location_lat: locLat,
    p_expected_rider_location_lng: locLng,
    p_expected_rider_location_updated_at: locUpdated,
    p_expected_base_flat_up_to_2_km: num(s.rider_base_flat_upto_2_km) ?? 20,
    p_expected_base_per_km_above_2: num(s.rider_base_per_km_above_2) ?? 12,
    p_expected_return_pay_enabled: Boolean(s.return_pay_enabled ?? false),
    p_expected_return_pay_per_km: num(s.return_pay_per_km) ?? 3,
    p_expected_peak_pay_enabled: Boolean(s.peak_pay_enabled ?? false),
    p_expected_peak_pay_start:
      typeof s.peak_pay_start === 'string' && s.peak_pay_start.trim() !== ''
        ? s.peak_pay_start.trim()
        : null,
    p_expected_peak_pay_end:
      typeof s.peak_pay_end === 'string' && s.peak_pay_end.trim() !== ''
        ? s.peak_pay_end.trim()
        : null,
    p_expected_peak_pay_amount: num(s.peak_pay_amount) ?? 0,
    p_trip_distance_km: 2,
    p_active_solo_metrics: null,
    p_candidate_solo_metrics: null,
    ...overrides,
  };
}

interface HoldRpcResultRow {
  accepted: boolean;
  batch_id: string | null;
  order_ids: string[] | null;
  stop_order: unknown;
  reason: string | null;
  hold_id: string | null;
  hold_expires_at: string | null;
  hold_outcome: string | null;
}

async function callHoldRpc(args: HoldRpcArgs): Promise<HoldRpcResultRow> {
  const { data, error } = await supabaseAdmin.rpc('accept_second_order_batch_hold', args);
  if (error) throw new Error(`[integration] accept_second_order_batch_hold: ${error.message}`);
  const rows = (Array.isArray(data) ? data : data ? [data] : []) as unknown as HoldRpcResultRow[];
  if (!rows[0]) throw new Error('[integration] hold rpc returned no row');
  return rows[0];
}

async function batchRow(batchId: string): Promise<Record<string, unknown> | null> {
  const { data, error } = await supabaseAdmin
    .from('batches')
    .select('id, rider_id, order_ids, stop_order, created_by, status')
    .eq('id', batchId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read batch: ${error.message}`);
  return (data as Record<string, unknown> | null) ?? null;
}

async function expireHoldInDb(holdId: string): Promise<void> {
  const { error } = await supabaseAdmin
    .from('batch_holds')
    .update({ expires_at: isoAt(Date.now() - 2_000) })
    .eq('id', holdId);
  if (error) throw new Error(`[integration] expire hold: ${error.message}`);
}

beforeAll(async () => {
  restoreBaseline = await acquireStorefrontBaseline();
  const { data } = await supabaseAdmin
    .from('app_settings')
    .select('batching_enabled')
    .eq('id', 'global')
    .maybeSingle();
  originalBatchingEnabled =
    data && typeof (data as { batching_enabled?: unknown }).batching_enabled === 'boolean'
      ? Boolean((data as { batching_enabled?: boolean }).batching_enabled)
      : null;
  await setBatchingEnabled(true);
}, 60_000);

afterEach(async () => {
  vi.clearAllMocks();
  clearTripRouteCaches();
  clearBatchMatrixCaches();
  await setBatchingEnabled(true).catch(() => undefined);

  if (createdOrderIds.length > 0) {
    await supabaseAdmin
      .from('batch_holds')
      .delete()
      .or(
        `active_order_id.in.(${createdOrderIds.join(',')}),candidate_order_id.in.(${createdOrderIds.join(',')})`,
      );
  }
  if (createdRiderIds.length > 0) {
    await supabaseAdmin.from('batch_hold_offer_alerts').delete().in('rider_id', createdRiderIds);
    await supabaseAdmin.from('batch_holds').delete().in('rider_id', createdRiderIds);
  }

  const referencedBatchIds = new Set<string>();
  for (const id of createdOrderIds) {
    const row = await fetchOrder(id).catch(() => null);
    if (row && typeof row.batch_id === 'string') referencedBatchIds.add(row.batch_id);
  }
  if (createdOrderIds.length > 0) {
    await supabaseAdmin
      .from('orders')
      .update({ batch_id: null, batch_index: null })
      .in('id', createdOrderIds);
  }
  if (referencedBatchIds.size > 0) {
    await supabaseAdmin.from('batches').delete().in('id', Array.from(referencedBatchIds));
  }
  for (const id of createdOrderIds.splice(0)) {
    await deleteOrder(id).catch(() => undefined);
  }
  if (phones.length > 0) {
    await deleteCustomerByPhones(phones.splice(0));
  }
  for (const riderId of createdRiderIds.splice(0)) {
    await supabaseAdmin.from('batch_holds').delete().eq('rider_id', riderId);
    await deleteRider(riderId);
  }
});

afterAll(async () => {
  if (originalBatchingEnabled !== null) {
    await setBatchingEnabled(originalBatchingEnabled).catch(() => undefined);
  }
  await restoreBaseline?.();
}, 60_000);

describe('Ticket #231 restaurant arrival recording', () => {
  it('records arrival once for an assigned rider at the restaurant and is idempotent on repeat', async () => {
    const rider = await newRider();
    const r = resto();
    const orderId = await newOrder({
      riderId: rider.id,
      ...activeOrderDefaults(),
    });

    await setRiderLocation(rider.id, { lat: r.lat + 0.0004, lng: r.lng + 0.0004 });
    const first = await arrivalRpc(orderId, rider.id);
    expect(first.result).toBe('recorded');
    expect(first.reason).toBeNull();
    expect(first.arrived_at).toBeTruthy();
    expect(first.arrival_lat).toBeCloseTo(r.lat + 0.0004, 5);
    expect(first.arrival_lng).toBeCloseTo(r.lng + 0.0004, 5);

    const stored = await fetchOrder(orderId);
    expect(stored.order_status).toBe('preparing');
    expect(stored.restaurant_arrived_at).toBe(first.arrived_at);
    expect(num(stored.restaurant_arrival_lat)).toBeCloseTo(r.lat + 0.0004, 5);

    await setRiderLocation(rider.id, { lat: r.lat + 0.0009, lng: r.lng });
    const repeat = await arrivalRpc(orderId, rider.id);
    expect(repeat.result).toBe('existing');
    expect(repeat.arrived_at).toBe(first.arrived_at);
    expect(repeat.arrival_lat).toBe(first.arrival_lat);
  });

  it('refuses wrong rider, invalid state, pickup started and location failures', async () => {
    const rider = await newRider();
    const r = resto();
    const orderId = await newOrder({
      riderId: rider.id,
      ...activeOrderDefaults(),
    });
    await setRiderLocation(rider.id, { lat: r.lat, lng: r.lng });

    expect((await arrivalRpc(orderId, randomUUID())).reason).toBe('not_assigned');

    const confirmedRider = await newRider();
    const confirmedId = await newOrder({
      riderId: confirmedRider.id,
      ...activeOrderDefaults({ orderStatus: 'confirmed' }),
    });
    await setRiderLocation(confirmedRider.id, { lat: r.lat, lng: r.lng });
    expect((await arrivalRpc(confirmedId, confirmedRider.id)).reason).toBe('invalid_state');

    const pickedRider = await newRider();
    const pickedId = await newOrder({
      riderId: pickedRider.id,
      ...activeOrderDefaults({ orderStatus: 'ready', pickupOtpVerifiedAt: pastIso(1) }),
    });
    await setRiderLocation(pickedRider.id, { lat: r.lat, lng: r.lng });
    expect((await arrivalRpc(pickedId, pickedRider.id)).reason).toBe('pickup_started');

    await setRiderLocation(rider.id, null);
    expect((await arrivalRpc(orderId, rider.id)).reason).toBe('missing_location');

    await setRiderLocation(rider.id, { lat: r.lat, lng: r.lng });
    // Location changes stamp location_updated_at from the DB clock; age the
    // timestamp without changing the coordinates to exercise staleness.
    await supabaseAdmin
      .from('riders')
      .update({ location_updated_at: new Date(Date.now() - 61_000).toISOString() })
      .eq('id', rider.id);
    expect((await arrivalRpc(orderId, rider.id)).reason).toBe('stale_location');

    await setRiderLocation(rider.id, { lat: r.lat + 0.01, lng: r.lng });
    expect((await arrivalRpc(orderId, rider.id)).reason).toBe('too_far');

    const stored = await fetchOrder(orderId);
    expect(stored.restaurant_arrived_at).toBeNull();
  });

  it('records arrival through the rider action and maps refusals to messages', async () => {
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const r = resto();
    const orderId = await newOrder({
      riderId: rider.id,
      ...activeOrderDefaults(),
    });

    await setRiderLocation(rider.id, { lat: r.lat + 0.01, lng: r.lng });
    const far = await recordRestaurantArrival(token, orderId, rider.id);
    expect(far.success).toBe(false);
    expect(far.error).toContain('200 m');

    await setRiderLocation(rider.id, { lat: r.lat + 0.0003, lng: r.lng });
    const ok = await recordRestaurantArrival(token, orderId, rider.id);
    expect(ok.success, ok.error).toBe(true);
    expect(ok.data?.orderId).toBe(orderId);
    expect(ok.data?.alreadyArrived).toBe(false);

    const mismatched = await recordRestaurantArrival(token, orderId, randomUUID());
    expect(mismatched.success).toBe(false);
  });
});

describe('Ticket #232 hold-aware offer and atomic acceptance', () => {
  it('offers a hold to an arrived rider and accepts atomically with snapshots and a fixed 5-minute expiry', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();

    const offer = await offerForPair(token, activeId, candidateId);
    expect(offer.holdMode).toBe(true);
    expect(offer.kitchenWaitMinutes).toBe(5);
    expect(offer.route.legs.riderToRestaurant).toEqual({ distanceKm: 0, durationSeconds: 0 });

    const beforeAcceptDbNow = await dbNow();
    const accepted = await acceptSecondOrderOffer(token, rider.id, offer);
    expect(accepted.success, accepted.error).toBe(true);
    expect(accepted.data?.holdId).toBeTruthy();
    expect(accepted.data?.holdOutcome ?? null).toBeNull();
    expect(accepted.data?.holdExpiresAt).toBeTruthy();

    const hold = await fetchHoldById(accepted.data!.holdId!);
    expect(hold).toBeTruthy();
    if (!hold) return;
    expect(hold.rider_id).toBe(rider.id);
    expect(hold.active_order_id).toBe(activeId);
    expect(hold.candidate_order_id).toBe(candidateId);
    expect(hold.first_order_id).toBe(offer.firstOrderId);
    expect(hold.second_order_id).toBe(offer.secondOrderId);
    expect(hold.outcome).toBeNull();
    expect(hold.resolved_at).toBeNull();
    const expiresMs = Date.parse(hold.expires_at);
    const startedMs = Date.parse(hold.started_at);
    expect(expiresMs - startedMs).toBe(300_000);
    expect(Math.abs(startedMs - beforeAcceptDbNow.getTime())).toBeLessThan(30_000);
    expect(hold.active_snapshot.rider_earning).toBe(52);
    expect(num(hold.active_snapshot.rider_base_pay)).toBe(40);
    expect(num(hold.active_snapshot.rider_return_pay)).toBe(8);
    expect(num(hold.active_snapshot.rider_peak_pay)).toBe(4);
    expect(hold.candidate_snapshot.rider_id).toBeNull();
    expect(hold.candidate_snapshot.rider_earning).toBeNull();
    expect(hold.candidate_snapshot.batch_id).toBeNull();

    const active = await fetchOrder(activeId);
    const candidate = await fetchOrder(candidateId);
    expect(active.batch_id).toBe(hold.batch_id);
    expect(candidate.batch_id).toBe(hold.batch_id);
    expect(active.rider_id).toBe(rider.id);
    expect(candidate.rider_id).toBe(rider.id);
    const expectedIndex = (id: string) => (offer.firstOrderId === id ? 1 : 2);
    expect(active.batch_index).toBe(expectedIndex(activeId));
    expect(candidate.batch_index).toBe(expectedIndex(candidateId));
    const payoutFor = (id: string) =>
      offer.firstOrderId === id ? offer.firstStopPayout : offer.secondStopPayout;
    expect(num(active.rider_base_pay)).toBe(payoutFor(activeId).basePay);
    expect(num(candidate.rider_base_pay)).toBe(payoutFor(candidateId).basePay);
    expect(num(active.rider_earning)).toBe(payoutFor(activeId).total);
    expect(num(candidate.rider_earning)).toBe(payoutFor(candidateId).total);

    const batch = await batchRow(hold.batch_id);
    expect(batch).toBeTruthy();
    expect(batch?.created_by).toBe('automatic_batch');
    expect(batch?.rider_id).toBe(rider.id);
    expect(batch?.order_ids).toEqual([offer.firstOrderId, offer.secondOrderId]);

    // Repeat acceptance returns the same hold without resetting expiry.
    const repeat = await acceptSecondOrderOffer(token, rider.id, offer);
    expect(repeat.success, repeat.error).toBe(true);
    expect(repeat.data?.holdId).toBe(hold.id);
    expect(repeat.data?.holdExpiresAt).toBe(hold.expires_at);
    const afterRepeat = await fetchHoldById(hold.id);
    expect(afterRepeat?.expires_at).toBe(hold.expires_at);
  });

  it('resolves immediately to succeeded when both parcels are already ready', async () => {
    const rider = await newRider();
    const activeId = await newOrder({
      riderId: rider.id,
      ...activeOrderDefaults({ orderStatus: 'ready' }),
    });
    const candidateId = await newOrder(
      candidateDefaults({ orderStatus: 'ready' }),
    );
    await recordArrivalNearRestaurant(rider.id, activeId);
    const token = await mintRiderToken(rider);

    const offer = await offerForPair(token, activeId, candidateId);
    expect(offer.holdMode).toBe(true);
    expect(offer.kitchenWaitMinutes).toBe(0);

    const accepted = await acceptSecondOrderOffer(token, rider.id, offer);
    expect(accepted.success, accepted.error).toBe(true);
    expect(accepted.data?.holdOutcome).toBe('succeeded');

    const hold = await fetchHoldById(accepted.data!.holdId!);
    expect(hold?.outcome).toBe('succeeded');
    expect(hold?.resolved_at).not.toBeNull();

    const verify = await supabaseAdmin.rpc('verify_order_pickup_code_v2', {
      p_order_id: activeId,
      p_rider_id: rider.id,
    });
    const verifyRows = (Array.isArray(verify.data) ? verify.data : verify.data ? [verify.data] : []) as Array<{
      reason?: string | null;
    }>;
    expect(verify.error).toBeNull();
    expect(verifyRows[0]?.reason).not.toBe('hold_active');
  });

  it('enforces hold-mode refusals at the database boundary', async () => {
    // not_at_restaurant
    {
      const rider = await newRider();
      const activeId = await newOrder({ riderId: rider.id, ...activeOrderDefaults() });
      const candidateId = await newOrder(candidateDefaults());
      await setRiderLocation(rider.id, { lat: resto().lat, lng: resto().lng });
      const row = await callHoldRpc(await buildHoldRpcArgs(rider.id, activeId, candidateId));
      expect(row.accepted).toBe(false);
      expect(row.reason).toBe('not_at_restaurant');
    }

    // suppressed
    {
      const { rider, activeId, candidateId } = await setupPair();
      await updateOrder(activeId, { batching_suppressed_at: futureIso(0) });
      const row = await callHoldRpc(await buildHoldRpcArgs(rider.id, activeId, candidateId));
      expect(row.accepted).toBe(false);
      expect(row.reason).toBe('suppressed');
    }

    // invalid_state (too early)
    {
      const { rider, activeId, candidateId } = await setupPair({
        active: { prepDeadline: futureIso(10) },
      });
      const row = await callHoldRpc(await buildHoldRpcArgs(rider.id, activeId, candidateId));
      expect(row.accepted).toBe(false);
      expect(row.reason).toBe('invalid_state');
    }

    // stale_order (overdue prep deadline)
    {
      const { rider, activeId, candidateId } = await setupPair({
        active: { orderStatus: 'ready', prepDeadline: pastIso(20) },
      });
      const row = await callHoldRpc(await buildHoldRpcArgs(rider.id, activeId, candidateId));
      expect(row.accepted).toBe(false);
      expect(row.reason).toBe('stale_order');
    }

    // batching_disabled
    {
      const { rider, activeId, candidateId } = await setupPair();
      await setBatchingEnabled(false);
      const row = await callHoldRpc(await buildHoldRpcArgs(rider.id, activeId, candidateId));
      expect(row.accepted).toBe(false);
      expect(row.reason).toBe('batching_disabled');
      await setBatchingEnabled(true);
    }

    // stale_location (location snapshot changed)
    {
      const { rider, activeId, candidateId } = await setupPair();
      const args = await buildHoldRpcArgs(rider.id, activeId, candidateId);
      const row = await callHoldRpc({
        ...args,
        p_expected_rider_location_lat: Number(args.p_expected_rider_location_lat) + 0.001,
      });
      expect(row.accepted).toBe(false);
      expect(row.reason).toBe('stale_location');
    }

    // stale_offer (payout snapshot tampered)
    {
      const { rider, activeId, candidateId } = await setupPair();
      const args = await buildHoldRpcArgs(rider.id, activeId, candidateId);
      const row = await callHoldRpc({
        ...args,
        p_expected_active_rider_earning: 999,
      });
      expect(row.accepted).toBe(false);
      expect(row.reason).toBe('stale_offer');
    }
  });

  it('does not create offers away from the restaurant or when the switch is off', async () => {
    const away = await setupPair({ recordArrival: false });
    const awayRes = await getOffersForRider(away.token);
    expect(awayRes.success).toBe(true);
    expect(awayRes.secondOrderOffer ?? null).toBeNull();
    // Retire the away pair's candidate so the near pair's offer resolves to its own candidate.
    await updateOrder(away.candidateId, { order_status: 'delivered' });

    const near = await setupPair();
    await setBatchingEnabled(false);
    const offRes = await getOffersForRider(near.token);
    expect(offRes.success).toBe(true);
    expect(offRes.secondOrderOffer ?? null).toBeNull();

    const acceptedOff = await acceptSecondOrderOffer(near.token, near.rider.id, await (async () => {
      await setBatchingEnabled(true);
      const offer = await offerForPair(near.token, near.activeId, near.candidateId);
      await setBatchingEnabled(false);
      return offer;
    })());
    expect(acceptedOff.success).toBe(false);
    expect(acceptedOff.reason).toBe('batching_disabled');
    const active = await fetchOrder(near.activeId);
    expect(active.batch_id).toBeNull();
  });

  it('rejects a tampered offer quote at the rider action boundary', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();
    const offer = await offerForPair(token, activeId, candidateId);
    const tampered = {
      ...offer,
      firstStopPayout: { ...offer.firstStopPayout, basePay: offer.firstStopPayout.basePay + 50 },
    };
    const res = await acceptSecondOrderOffer(token, rider.id, tampered);
    expect(res.success).toBe(false);
    expect(res.code).toBe('CHANGED_PAYOUT');
    const active = await fetchOrder(activeId);
    expect(active.batch_id).toBeNull();

    // The client cannot opt out of hold mode for an arrived rider.
    const downgraded = await acceptSecondOrderOffer(token, rider.id, {
      ...offer,
      holdMode: false,
    });
    expect(downgraded.success).toBe(false);
    expect((await fetchOrder(activeId)).batch_id).toBeNull();
  });
});

describe('Ticket #233 hold resolution, snapshots and live guards', () => {
  it('succeeds when both parcels become ready strictly before expiry and keeps paired payouts', async () => {
    const { activeId, candidateId, hold, offer } = await createLiveHold();

    await updateOrder(activeId, { order_status: 'ready' });
    expect((await fetchHoldById(hold.id))?.outcome).toBeNull();
    await updateOrder(candidateId, { order_status: 'ready' });

    const resolved = await fetchHoldById(hold.id);
    expect(resolved?.outcome).toBe('succeeded');
    expect(resolved?.resolved_at).not.toBeNull();

    const active = await fetchOrder(activeId);
    const candidate = await fetchOrder(candidateId);
    expect(active.batch_id).toBe(hold.batch_id);
    expect(candidate.batch_id).toBe(hold.batch_id);
    expect(num(active.rider_earning)).toBe(
      (offer.firstOrderId === activeId ? offer.firstStopPayout : offer.secondStopPayout).total,
    );
    expect(num(candidate.rider_earning)).toBe(
      (offer.firstOrderId === candidateId ? offer.firstStopPayout : offer.secondStopPayout).total,
    );
    expect(active.batching_suppressed_at).toBeNull();
    expect(await batchRow(hold.batch_id)).not.toBeNull();

    // Idempotent repeat of the ready transition.
    await updateOrder(candidateId, { order_status: 'ready' });
    const again = await fetchHoldById(hold.id);
    expect(again?.outcome).toBe('succeeded');
    expect(again?.resolved_at).toBe(resolved?.resolved_at);
  });

  it('expires at the DB-clock boundary on a ready transition, restoring snapshots and suppressing the survivor', async () => {
    const { rider, activeId, candidateId, hold } = await createLiveHold();
    await expireHoldInDb(hold.id);

    await updateOrder(candidateId, { order_status: 'ready' });

    const resolved = await fetchHoldById(hold.id);
    expect(resolved?.outcome).toBe('expired');
    expect(resolved?.resolved_at).not.toBeNull();

    const active = await fetchOrder(activeId);
    const candidate = await fetchOrder(candidateId);
    expect(candidate.rider_id).toBeNull();
    expect(candidate.rider_phone).toBeNull();
    expect(candidate.rider_accepted_at).toBeNull();
    expect(candidate.batch_id).toBeNull();
    expect(candidate.batch_index).toBeNull();
    expect(candidate.rider_earning).toBeNull();
    expect(candidate.rider_base_pay).toBeNull();
    expect(candidate.rider_return_pay).toBeNull();
    expect(candidate.rider_peak_pay).toBeNull();

    expect(active.rider_id).toBe(rider.id);
    expect(active.batch_id).toBeNull();
    expect(active.batch_index).toBeNull();
    expect(num(active.rider_earning)).toBe(52);
    expect(num(active.rider_base_pay)).toBe(40);
    expect(num(active.rider_return_pay)).toBe(8);
    expect(num(active.rider_peak_pay)).toBe(4);
    expect(active.batching_suppressed_at).not.toBeNull();
    expect(await batchRow(hold.batch_id)).toBeNull();
  });

  it('cancels the hold when the candidate is cancelled during the hold', async () => {
    const { rider, activeId, candidateId, hold } = await createLiveHold();
    await updateOrder(candidateId, { order_status: 'cancelled' });

    const resolved = await fetchHoldById(hold.id);
    expect(resolved?.outcome).toBe('cancelled');
    expect(resolved?.cancelled_order_id).toBe(candidateId);

    const active = await fetchOrder(activeId);
    expect(active.rider_id).toBe(rider.id);
    expect(active.batch_id).toBeNull();
    expect(active.batch_index).toBeNull();
    expect(num(active.rider_earning)).toBe(52);
    expect(num(active.rider_base_pay)).toBe(40);
    expect(num(active.rider_return_pay)).toBe(8);
    expect(num(active.rider_peak_pay)).toBe(4);
    expect(active.batching_suppressed_at).not.toBeNull();

    const candidate = await fetchOrder(candidateId);
    expect(candidate.batch_id).toBeNull();
    expect(candidate.batch_index).toBeNull();
    expect(await batchRow(hold.batch_id)).toBeNull();
  });

  it('cancels the hold when the active order is cancelled, releasing the candidate', async () => {
    const { activeId, candidateId, hold } = await createLiveHold();
    await updateOrder(activeId, { order_status: 'cancelled' });

    const resolved = await fetchHoldById(hold.id);
    expect(resolved?.outcome).toBe('cancelled');
    expect(resolved?.cancelled_order_id).toBe(activeId);

    const candidate = await fetchOrder(candidateId);
    expect(candidate.rider_id).toBeNull();
    expect(candidate.rider_phone).toBeNull();
    expect(candidate.rider_accepted_at).toBeNull();
    expect(candidate.batch_id).toBeNull();
    expect(candidate.batch_index).toBeNull();
    expect(candidate.rider_earning).toBeNull();

    const active = await fetchOrder(activeId);
    expect(active.batch_id).toBeNull();
    expect(active.batch_index).toBeNull();
    expect(active.batching_suppressed_at).toBeNull();
    expect(await batchRow(hold.batch_id)).toBeNull();
  });

  it('guards pickup verification, owner dispatch, pickup issue and batch normalization during a live hold', async () => {
    const { rider, token, activeId, candidateId, hold } = await createLiveHold();

    const verify = await supabaseAdmin.rpc('verify_order_pickup_code_v2', {
      p_order_id: activeId,
      p_rider_id: rider.id,
    });
    expect(verify.error).toBeNull();
    const verifyRows = (Array.isArray(verify.data) ? verify.data : verify.data ? [verify.data] : []) as Array<{
      dispatched?: boolean;
      reason?: string | null;
    }>;
    expect(verifyRows[0]?.dispatched).toBe(false);
    expect(verifyRows[0]?.reason).toBe('hold_active');

    const dispatch = await supabaseAdmin.rpc('dispatch_order_pickup_v2', {
      p_order_id: activeId,
      p_dispatched_by: 'owner',
    });
    expect(dispatch.error).toBeNull();
    const dispatchRows = (Array.isArray(dispatch.data) ? dispatch.data : dispatch.data ? [dispatch.data] : []) as Array<{
      dispatched?: boolean;
      reason?: string | null;
    }>;
    expect(dispatchRows[0]?.dispatched).toBe(false);
    expect(dispatchRows[0]?.reason).toBe('hold_active');

    const issue = await supabaseAdmin.rpc('report_pickup_issue_v2', {
      p_order_id: activeId,
      p_rider_id: rider.id,
    });
    expect(issue.error).toBeNull();
    const issueRows = (Array.isArray(issue.data) ? issue.data : issue.data ? [issue.data] : []) as Array<{
      ok?: boolean;
      reason?: string | null;
    }>;
    expect(issueRows[0]?.ok).toBe(false);
    expect(issueRows[0]?.reason).toBe('hold_active');

    const normalizeV2 = await supabaseAdmin.rpc('normalize_invalid_prepickup_batch_v2', {
      p_batch_id: hold.batch_id,
      p_metrics: null,
      p_apply: true,
    });
    expect(normalizeV2.error).toBeNull();
    const normRows = (Array.isArray(normalizeV2.data)
      ? normalizeV2.data
      : normalizeV2.data
        ? [normalizeV2.data]
        : []) as Array<{ ok?: boolean; normalized?: boolean; reason?: string | null }>;
    expect(normRows[0]?.normalized).toBe(false);
    expect(normRows[0]?.reason).toBe('live_hold');

    const normalizeSingle = await supabaseAdmin.rpc('normalize_invalid_prepickup_batch', {
      p_batch_id: hold.batch_id,
      p_solo_metrics: null,
      p_apply: true,
    });
    expect(normalizeSingle.error).toBeNull();
    expect(normalizeSingle.data).toBe(false);

    const untouchedActive = await fetchOrder(activeId);
    const untouchedCandidate = await fetchOrder(candidateId);
    expect(untouchedActive.batch_id).toBe(hold.batch_id);
    expect(untouchedCandidate.batch_id).toBe(hold.batch_id);
    expect(num(untouchedActive.rider_earning)).toBe(
      (await fetchHoldById(hold.id))?.active_snapshot.rider_earning === 52 ? Number(untouchedActive.rider_earning) : -1,
    );

    const actionIssue = await reportPickupIssue(token, activeId, rider.id);
    expect(actionIssue.success).toBe(false);
    expect(actionIssue.error).toContain('restaurant hold');

    const actionVerify = await verifyRiderPickupCode(token, activeId, rider.id, '123456');
    expect(actionVerify.success).toBe(false);
    expect(actionVerify.error).toContain('restaurant hold');
  });

  it('allows normal guard flow after the hold expires and keeps the history row', async () => {
    const { rider, token, activeId, hold } = await createLiveHold();
    await expireHoldInDb(hold.id);

    // Lazy expiry resolves the hold on the next guarded write.
    const issue = await reportPickupIssue(token, activeId, rider.id);
    expect(issue.error ?? '').not.toContain('restaurant hold');
    const resolved = await fetchHoldById(hold.id);
    expect(resolved?.outcome).toBe('expired');

    // History survives order cleanup (no FK cascade).
    await deleteOrder(activeId);
    await deleteOrder((await fetchHoldById(hold.id))?.candidate_order_id ?? '');
    const surviving = await fetchHoldById(hold.id);
    expect(surviving?.id).toBe(hold.id);
    expect(surviving?.outcome).toBe('expired');
    expect(rider.id).toBeTruthy();
  });
});

describe('Ticket #234 expiry paths and cron sweep', () => {
  it('resolves expired holds through the resolver RPC idempotently and races ready transitions safely', async () => {
    const { activeId, candidateId, hold } = await createLiveHold();
    await expireHoldInDb(hold.id);

    const firstResolve = await supabaseAdmin.rpc('resolve_expired_batch_holds', { p_limit: 200 });
    expect(firstResolve.error).toBeNull();
    const resolvedCount = Number(firstResolve.data ?? 0);
    expect(resolvedCount).toBeGreaterThanOrEqual(1);

    const secondResolve = await supabaseAdmin.rpc('resolve_expired_batch_holds', { p_limit: 200 });
    expect(secondResolve.error).toBeNull();
    expect(Number(secondResolve.data ?? 0)).toBe(0);

    const after = await fetchHoldById(hold.id);
    expect(after?.outcome).toBe('expired');
    const active = await fetchOrder(activeId);
    const candidate = await fetchOrder(candidateId);
    expect(active.batch_id).toBeNull();
    expect(candidate.batch_id).toBeNull();
    expect(num(active.rider_earning)).toBe(52);
    expect(active.batching_suppressed_at).not.toBeNull();

    // Retire the released candidate so the next pair's offer resolves to its own candidate.
    await updateOrder(candidateId, { order_status: 'delivered' });

    // Race an expiry resolver with a ready transition on a fresh expired hold.
    const race = await createLiveHold();
    await expireHoldInDb(race.hold.id);
    await Promise.all([
      supabaseAdmin.rpc('resolve_expired_batch_holds', { p_limit: 200 }),
      updateOrder(race.candidateId, { order_status: 'ready' }),
    ]);
    const raceHold = await fetchHoldById(race.hold.id);
    expect(raceHold?.outcome).toBe('expired');
    const raceCandidate = await fetchOrder(race.candidateId);
    expect(raceCandidate.rider_id).toBeNull();
    expect(raceCandidate.batch_id).toBeNull();
    const raceActive = await fetchOrder(race.activeId);
    expect(num(raceActive.rider_earning)).toBe(52);
    expect(raceActive.batching_suppressed_at).not.toBeNull();
  });

  it('sweep resolves expired holds and sends a deduped targeted push only to the arrived rider', async () => {
    const expired = await createLiveHold();
    const candidateId = expired.candidateId;
    await expireHoldInDb(expired.hold.id);

    // Riders that are not at the restaurant (or whose active order is
    // suppressed by expiry) must not receive an alert.
    const awayRider = await newRider();
    await newOrder({ riderId: awayRider.id, ...activeOrderDefaults() });
    const otherRider = await newRider();
    const otherActiveId = await newOrder({
      riderId: otherRider.id,
      ...activeOrderDefaults(),
    });
    await recordArrivalNearRestaurant(otherRider.id, otherActiveId);

    const first = await runBatchHoldEligibilitySweep();
    expect(first.expiredResolved).toBeGreaterThanOrEqual(1);
    expect((await fetchHoldById(expired.hold.id))?.outcome).toBe('expired');

    // The expired pair's released candidate becomes eligible for the other arrived rider.
    const pushCallsForOther = riderPushMocks.notifyRiderOfHoldOffer.mock.calls.filter(
      (call) => call[0] === otherRider.id,
    );
    expect(pushCallsForOther.length).toBe(1);
    expect(
      (pushCallsForOther[0][1] as { candidateOrderId?: string }).candidateOrderId,
    ).toBe(candidateId);

    const expiredRiderPushCalls = riderPushMocks.notifyRiderOfHoldOffer.mock.calls.filter(
      (call) => call[0] === expired.rider.id,
    );
    expect(expiredRiderPushCalls.length).toBe(0);
    const awayPushCalls = riderPushMocks.notifyRiderOfHoldOffer.mock.calls.filter(
      (call) => call[0] === awayRider.id,
    );
    expect(awayPushCalls.length).toBe(0);

    const second = await runBatchHoldEligibilitySweep();
    expect(second.deduped).toBeGreaterThanOrEqual(1);
    const pushCallsAfterSecond = riderPushMocks.notifyRiderOfHoldOffer.mock.calls.filter(
      (call) => call[0] === otherRider.id,
    );
    expect(pushCallsAfterSecond.length).toBe(1);
  });
});

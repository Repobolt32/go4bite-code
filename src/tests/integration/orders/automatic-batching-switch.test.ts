import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
  acceptSecondOrderOffer,
  getOffersForRider,
} from '@/app/actions/riderActions.server';
import { updateAppSettings } from '@/app/actions/settingsActions';
import type { SecondOrderOffer } from '@/lib/automaticBatch';
import { isAutomaticBatchingEnabled } from '@/lib/batchingConfig';
import { clearBatchMatrixCaches } from '@/lib/batchMatrix';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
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

const TAG = `IT-BATCH-SWITCH-${uniqueSuffix()}`;
const CREATED_BY = 'automatic_batch';

let restoreBaseline: () => Promise<void>;
let appSettingsSnapshot: Array<Record<string, unknown>> = [];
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

async function newOrder(overrides: Partial<SeedOrderInput> = {}): Promise<string> {
  const phone = uniquePhone('78');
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

async function setupPair() {
  const rider = await newRider();
  const activeId = await newOrder({ riderId: rider.id, ...activeDefaults() });
  const candidateId = await newOrder(candidateDefaults());
  await touchRiderLocation(rider.id);
  const token = await mintRiderToken(rider);
  return { rider, token, activeId, candidateId };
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

async function getBatchRow(batchId: string) {
  const { data, error } = await supabaseAdmin
    .from('batches')
    .select('id, rider_id, order_ids, stop_order, created_by, status')
    .eq('id', batchId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read batch ${batchId}: ${error.message}`);
  return data as {
    id: string;
    rider_id: string | null;
    order_ids: string[] | null;
    stop_order: unknown;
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

async function setBatchingEnabled(enabled: boolean): Promise<void> {
  const { error } = await supabaseAdmin
    .from('app_settings')
    .update({ batching_enabled: enabled })
    .eq('id', 'global');
  if (error) throw new Error(`[integration] set batching_enabled: ${error.message}`);
}

async function readBatchingEnabled(): Promise<boolean | null> {
  const { data, error } = await supabaseAdmin
    .from('app_settings')
    .select('batching_enabled')
    .eq('id', 'global')
    .maybeSingle();
  if (error) throw new Error(`[integration] read batching_enabled: ${error.message}`);
  return data ? ((data as { batching_enabled: boolean }).batching_enabled ?? null) : null;
}

async function snapshotSettings(): Promise<Array<Record<string, unknown>>> {
  const { data, error } = await supabaseAdmin.from('app_settings').select('*');
  if (error || !data) {
    throw new Error(`[integration] snapshot app_settings: ${error?.message ?? 'no rows'}`);
  }
  return data as Array<Record<string, unknown>>;
}

async function restoreSettings(snapshot: Array<Record<string, unknown>>): Promise<void> {
  if (snapshot.length === 0) return;
  const { error } = await supabaseAdmin.from('app_settings').upsert(snapshot);
  if (error) throw new Error(`[integration] restore app_settings: ${error.message}`);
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

interface RpcResultRow {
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
): Promise<RpcResultRow> {
  const { data, error } = await supabaseAdmin.rpc('accept_second_order_batch_v2', args);
  if (error) throw new Error(`[integration] accept_second_order_batch_v2: ${error.message}`);
  const rows = (Array.isArray(data) ? data : data ? [data] : []) as unknown as RpcResultRow[];
  const row = rows[0];
  if (!row) throw new Error('[integration] accept_second_order_batch_v2 returned no row');
  return row;
}

async function invokeAcceptV3(
  args: Awaited<ReturnType<typeof buildAcceptV2Args>>,
): Promise<RpcResultRow> {
  const { data, error } = await supabaseAdmin.rpc('accept_second_order_batch_v3', {
    ...args,
    p_active_solo_metrics: null,
    p_candidate_solo_metrics: null,
  });
  if (error) throw new Error(`[integration] accept_second_order_batch_v3: ${error.message}`);
  const rows = (Array.isArray(data) ? data : data ? [data] : []) as unknown as RpcResultRow[];
  const row = rows[0];
  if (!row) throw new Error('[integration] accept_second_order_batch_v3 returned no row');
  return row;
}

async function setupLegacyStalePair() {
  const pair = await setupPair();
  const staleActiveBatchId = await createBatch(pair.rider.id, [randomUUID()]);
  await updateOrder(pair.activeId, { batch_id: staleActiveBatchId, batch_index: 1 });
  // Assignment trigger requires a rider when batch metadata is seeded; clear it
  // afterwards to reproduce the stale unassigned-candidate shape.
  await updateOrder(pair.candidateId, { rider_id: pair.rider.id });
  const staleCandidateBatchId = await createBatch(pair.rider.id, [pair.candidateId]);
  await updateOrder(pair.candidateId, {
    batch_id: staleCandidateBatchId,
    batch_index: 1,
  });
  await updateOrder(pair.candidateId, { rider_id: null });
  await touchRiderLocation(pair.rider.id);
  return { ...pair, staleActiveBatchId, staleCandidateBatchId };
}

async function expectNoWrites(
  label: string,
  opts: {
    riderId: string;
    activeId: string;
    candidateId: string;
    expectedBatches: number;
  },
): Promise<void> {
  const activeAfter = await getOrder(opts.activeId);
  const candidateAfter = await getOrder(opts.candidateId);
  expect(activeAfter.batch_id, `${label}: active batch`).toBeNull();
  expect(activeAfter.batch_index, `${label}: active batch index`).toBeNull();
  expect(activeAfter.rider_earning, `${label}: active earning`).toBe(25);
  expect(candidateAfter.rider_id, `${label}: candidate rider`).toBeNull();
  expect(candidateAfter.batch_id, `${label}: candidate batch`).toBeNull();
  expect(candidateAfter.batch_index, `${label}: candidate batch index`).toBeNull();
  expect(candidateAfter.rider_earning, `${label}: candidate earning`).toBeNull();
  expect(await countBatchesForRider(opts.riderId), `${label}: batch count`).toBe(
    opts.expectedBatches,
  );
}

function makeDbClient(): pg.Client {
  const raw = process.env.SUPABASE_DB_URL?.trim();
  if (!raw) throw new Error('[integration] SUPABASE_DB_URL is required for lock-race tests');
  const connectionString = raw.includes(':5432') ? raw.replace(':5432', ':6543') : raw;
  return new pg.Client({ connectionString, ssl: { rejectUnauthorized: false } });
}

async function waitFor(predicate: () => Promise<boolean>, label: string, timeoutMs = 8_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await predicate()) return;
    await sleep(50);
  }
  throw new Error(`[integration] timed out waiting for ${label}`);
}

async function lockWaiterCount(client: pg.Client): Promise<number> {
  const { rows } = await client.query(
    `SELECT count(*)::int AS waiting
       FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND pid <> pg_backend_pid()`,
  );
  return Number(rows[0]?.waiting ?? 0);
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

describe('Ticket #228 second-order acceptance honours Automatic batching switch', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
    await setBatchingEnabled(true);
    appSettingsSnapshot = await snapshotSettings();
  }, 60_000);

  beforeEach(async () => {
    await signInAdmin();
  });

  afterEach(async () => {
    integrationRequest.reset();
    clearTripRouteCaches();
    clearBatchMatrixCaches();

    const referencedBatchIds = new Set<string>();
    if (createdOrderIds.length > 0) {
      const { data } = await supabaseAdmin
        .from('orders')
        .select('batch_id')
        .in('id', createdOrderIds);
      for (const row of data ?? []) {
        const batchId = (row as { batch_id: string | null }).batch_id;
        if (batchId) referencedBatchIds.add(batchId);
      }
      await supabaseAdmin
        .from('orders')
        .update({ batch_id: null, batch_index: null })
        .in('id', createdOrderIds);
    }
    const batchIds = Array.from(new Set([...createdBatchIds, ...referencedBatchIds]));
    if (batchIds.length > 0) {
      await supabaseAdmin.from('batches').delete().in('id', batchIds);
    }
    createdBatchIds.length = 0;

    for (const id of createdOrderIds.splice(0)) {
      await deleteOrder(id);
    }
    for (const phone of phones.splice(0)) {
      await deleteCustomerByPhones([phone]);
    }
    for (const riderId of createdRiderIds.splice(0)) {
      await deleteRider(riderId);
    }
    await restoreSettings(appSettingsSnapshot);
  });

  afterAll(async () => {
    integrationRequest.reset();
    await restoreSettings(appSettingsSnapshot).catch(() => undefined);
    await restoreBaseline?.();
  }, 60_000);

  it('refuses v2 acceptance and the action when off with no writes, then accepts again when back on', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();
    const offer = (await getOffersForRider(token)).secondOrderOffer;
    expect(offer?.candidateOrderId).toBe(candidateId);
    const args = await buildAcceptV2Args(offer!, rider.id, activeId, candidateId);

    await setBatchingEnabled(false);

    const actionRes = await acceptSecondOrderOffer(token, rider.id, offer!);
    expect(actionRes.success).toBe(false);
    expect(actionRes.code).toBe('STALE_OFFER');
    expect(actionRes.reason).toBe('batching_disabled');
    expect(actionRes.refresh).toBe(true);
    await expectNoWrites('action refusal', {
      riderId: rider.id,
      activeId,
      candidateId,
      expectedBatches: 0,
    });

    const refused = await invokeAcceptV2(args);
    expect(refused.accepted).toBe(false);
    expect(refused.reason).toBe('batching_disabled');
    expect(refused.batch_id).toBeNull();
    expect(refused.order_ids ?? []).toEqual([]);
    await expectNoWrites('v2 refusal', {
      riderId: rider.id,
      activeId,
      candidateId,
      expectedBatches: 0,
    });

    await setBatchingEnabled(true);
    await touchRiderLocation(rider.id);
    const freshOffer = (await getOffersForRider(token)).secondOrderOffer;
    expect(freshOffer?.candidateOrderId).toBe(candidateId);
    const freshArgs = await buildAcceptV2Args(freshOffer!, rider.id, activeId, candidateId);
    const accepted = await invokeAcceptV2(freshArgs);
    expect(accepted.accepted, accepted.reason ?? '').toBe(true);
    expect(accepted.batch_id).toBeTruthy();
    const activeAfter = await getOrder(activeId);
    const candidateAfter = await getOrder(candidateId);
    expect(activeAfter.batch_id).toBe(accepted.batch_id);
    expect(candidateAfter.batch_id).toBe(accepted.batch_id);
    expect(candidateAfter.rider_id).toBe(rider.id);
    expect(await countBatchesForRider(rider.id)).toBe(1);
  });

  it('refuses v3 legacy-path acceptance with batching_disabled before normalizing stale batch metadata', async () => {
    const {
      rider,
      token,
      activeId,
      candidateId,
      staleActiveBatchId,
      staleCandidateBatchId,
    } = await setupLegacyStalePair();

    const offerRes = await getOffersForRider(token);
    expect(offerRes.success, offerRes.success ? '' : offerRes.error).toBe(true);
    const offer = offerRes.secondOrderOffer;
    expect(offer?.candidateOrderId).toBe(candidateId);
    const args = await buildAcceptV2Args(offer!, rider.id, activeId, candidateId);

    const activeBefore = await getOrder(activeId);
    const candidateBefore = await getOrder(candidateId);
    const activeBatchBefore = await getBatchRow(staleActiveBatchId);
    const candidateBatchBefore = await getBatchRow(staleCandidateBatchId);

    await setBatchingEnabled(false);
    const refused = await invokeAcceptV3(args);
    expect(refused.accepted).toBe(false);
    expect(refused.reason).toBe('batching_disabled');
    expect(await getOrder(activeId)).toEqual(activeBefore);
    expect(await getOrder(candidateId)).toEqual(candidateBefore);
    expect(await getBatchRow(staleActiveBatchId)).toEqual(activeBatchBefore);
    expect(await getBatchRow(staleCandidateBatchId)).toEqual(candidateBatchBefore);
    expect(await countBatchesForRider(rider.id)).toBe(2);
  });

  it('treats a missing global settings row as enabled for offers, v2 and v3 acceptance', async () => {
    const first = await setupPair();
    const firstOffer = (await getOffersForRider(first.token)).secondOrderOffer;
    expect(firstOffer?.candidateOrderId).toBe(first.candidateId);
    const firstArgs = await buildAcceptV2Args(
      firstOffer!,
      first.rider.id,
      first.activeId,
      first.candidateId,
    );

    const snapshot = await snapshotSettings();
    try {
      const { error } = await supabaseAdmin.from('app_settings').delete().eq('id', 'global');
      if (error) throw new Error(`[integration] delete global settings: ${error.message}`);

      expect(await isAutomaticBatchingEnabled()).toBe(true);
      const offersMissing = await getOffersForRider(first.token);
      expect(offersMissing.success, offersMissing.success ? '' : offersMissing.error).toBe(true);
      expect(offersMissing.secondOrderOffer?.candidateOrderId).toBe(first.candidateId);

      const v2Row = await invokeAcceptV2(firstArgs);
      expect(v2Row.accepted, v2Row.reason ?? '').toBe(true);
      expect(v2Row.batch_id).toBeTruthy();
      expect((await getOrder(first.candidateId)).rider_id).toBe(first.rider.id);

      const second = await setupPair();
      const secondOffer = (await getOffersForRider(second.token)).secondOrderOffer;
      expect(secondOffer?.candidateOrderId).toBe(second.candidateId);
      const secondArgs = await buildAcceptV2Args(
        secondOffer!,
        second.rider.id,
        second.activeId,
        second.candidateId,
      );
      const v3Row = await invokeAcceptV3(secondArgs);
      expect(v3Row.accepted, v3Row.reason ?? '').toBe(true);
      expect(v3Row.batch_id).toBeTruthy();
      expect((await getOrder(second.candidateId)).rider_id).toBe(second.rider.id);
    } finally {
      await restoreSettings(snapshot);
    }
  });

  it('blocks acceptance on the settings row lock while a switch-off save commits first', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();
    const offer = (await getOffersForRider(token)).secondOrderOffer!;
    expect(offer).toBeTruthy();
    const args = await buildAcceptV2Args(offer, rider.id, activeId, candidateId);

    const client = makeDbClient();
    await client.connect();
    let acceptPromise: Promise<RpcResultRow> | null = null;
    try {
      await client.query('BEGIN');
      await client.query(
        "UPDATE public.app_settings SET batching_enabled = false, updated_at = now() WHERE id = 'global'",
      );

      const waitersBeforeAccept = await lockWaiterCount(client);
      acceptPromise = invokeAcceptV2(args);
      await waitFor(async () => {
        return (await lockWaiterCount(client)) > waitersBeforeAccept;
      }, 'acceptance waiting on app_settings share lock');

      let settled = false;
      void acceptPromise.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await sleep(100);
      expect(settled).toBe(false);

      await client.query('COMMIT');
      const row = await acceptPromise;
      expect(row.accepted).toBe(false);
      expect(row.reason).toBe('batching_disabled');
      expect(await readBatchingEnabled()).toBe(false);
      await expectNoWrites('off-save-first race', {
        riderId: rider.id,
        activeId,
        candidateId,
        expectedBatches: 0,
      });
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end().catch(() => undefined);
      await acceptPromise?.catch(() => undefined);
    }
  });

  it('holds the settings share lock during in-flight acceptance so a switch-off save waits and the accepted batch stands', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();
    const offer = (await getOffersForRider(token)).secondOrderOffer!;
    expect(offer).toBeTruthy();
    const args = await buildAcceptV2Args(offer, rider.id, activeId, candidateId);

    const client = makeDbClient();
    await client.connect();
    let acceptPromise: Promise<RpcResultRow> | null = null;
    let savePromise: ReturnType<typeof updateAppSettings> | null = null;
    try {
      await client.query('BEGIN');
      await client.query('LOCK TABLE public.batches IN SHARE ROW EXCLUSIVE MODE');

      const waitersBeforeAccept = await lockWaiterCount(client);
      acceptPromise = invokeAcceptV2(args);
      await waitFor(async () => {
        return (await lockWaiterCount(client)) > waitersBeforeAccept;
      }, 'acceptance blocked at batch insert after settings read');

      const waitersBeforeSave = await lockWaiterCount(client);
      savePromise = updateAppSettings({ batching_enabled: false });
      await waitFor(async () => {
        return (await lockWaiterCount(client)) > waitersBeforeSave;
      }, 'switch-off save waiting on acceptance settings lock');

      let saveSettled = false;
      void savePromise.then(
        () => {
          saveSettled = true;
        },
        () => {
          saveSettled = true;
        },
      );
      await sleep(100);
      expect(saveSettled).toBe(false);

      await client.query('ROLLBACK');
      const [acceptRow, saveResult] = await Promise.all([acceptPromise, savePromise]);
      expect(acceptRow.accepted, acceptRow.reason ?? '').toBe(true);
      expect(acceptRow.batch_id).toBeTruthy();
      expect(saveResult.success, saveResult.error).toBe(true);
      expect(await readBatchingEnabled()).toBe(false);
      const activeAfter = await getOrder(activeId);
      const candidateAfter = await getOrder(candidateId);
      expect(activeAfter.batch_id).toBe(acceptRow.batch_id);
      expect(candidateAfter.batch_id).toBe(acceptRow.batch_id);
      expect(candidateAfter.rider_id).toBe(rider.id);
      expect(await countBatchesForRider(rider.id)).toBe(1);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      await client.end().catch(() => undefined);
      await acceptPromise?.catch(() => undefined);
      await savePromise?.catch(() => undefined);
    }
  });

  it('keeps a concurrent switch-off save and second-order acceptance all-or-nothing', async () => {
    const { rider, token, activeId, candidateId } = await setupPair();
    const offer = (await getOffersForRider(token)).secondOrderOffer!;
    expect(offer).toBeTruthy();

    const [saveResult, acceptResult] = await Promise.all([
      updateAppSettings({ batching_enabled: false }),
      acceptSecondOrderOffer(token, rider.id, offer),
    ]);

    expect(saveResult.success, saveResult.error).toBe(true);
    expect(await readBatchingEnabled()).toBe(false);
    const activeAfter = await getOrder(activeId);
    const candidateAfter = await getOrder(candidateId);
    if (acceptResult.success) {
      expect(candidateAfter.rider_id).toBe(rider.id);
      expect(activeAfter.batch_id).toBeTruthy();
      expect(candidateAfter.batch_id).toBe(activeAfter.batch_id);
      expect(await countBatchesForRider(rider.id)).toBe(1);
    } else {
      expect(acceptResult.code).toBe('STALE_OFFER');
      expect(acceptResult.reason).toBe('batching_disabled');
      expect(acceptResult.refresh).toBe(true);
      expect(activeAfter.batch_id).toBeNull();
      expect(candidateAfter.rider_id).toBeNull();
      expect(candidateAfter.batch_id).toBeNull();
      expect(await countBatchesForRider(rider.id)).toBe(0);
    }
  });
});

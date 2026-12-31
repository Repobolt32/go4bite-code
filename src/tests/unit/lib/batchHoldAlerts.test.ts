import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  from: vi.fn(),
  rpc: vi.fn(),
  notifyRiderOfHoldOffer: vi.fn(async () => true),
  isAutomaticBatchingEnabled: vi.fn(async () => true),
  resolveRiderProfileLock: vi.fn(() => ({ locked: false })),
  isRiderAtRestaurantForHold: vi.fn(() => true),
  isInvalidPrePickupBatch: vi.fn(async () => false),
  selectBestSecondOrderOffer: vi.fn(),
  getRiderPayoutConfig: vi.fn(async () => ({
    flatUpTo2Km: 20,
    perKmAbove2: 12,
    returnPayEnabled: false,
    returnPayPerKm: 3,
    peakPayEnabled: false,
    peakPayAmount: 0,
  })),
}));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: mocks.from, rpc: mocks.rpc },
}));

vi.mock('@/lib/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock('@/lib/validation', () => ({
  getRestoCoordinates: () => ({ lat: 12.97, lng: 77.59 }),
}));

vi.mock('@/lib/batchingConfig', () => ({
  isAutomaticBatchingEnabled: mocks.isAutomaticBatchingEnabled,
}));

vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: mocks.getRiderPayoutConfig,
}));

vi.mock('@/lib/cancellation', () => ({
  resolveRiderProfileLock: mocks.resolveRiderProfileLock,
}));

vi.mock('@/lib/restaurantBatchHolds', () => ({
  isRiderAtRestaurantForHold: mocks.isRiderAtRestaurantForHold,
}));

vi.mock('@/lib/batchDissolution', () => ({
  isInvalidPrePickupBatch: mocks.isInvalidPrePickupBatch,
}));

vi.mock('@/lib/secondOrderOffer', () => ({
  closedPickupCodeIds: () => new Set<string>(),
  isActiveOrderEligibleForSecondOrder: () => true,
  isCandidateOrderEligibleForSecondOrder: () => true,
  isCandidateRejectedForCurrentTrip: () => false,
  toOrderSnapshot: (row: unknown) => row,
  toRiderLocationSnapshot: () => ({ lat: 12.97, lng: 77.59, updatedAt: new Date().toISOString() }),
  activeTripStartIso: () => '2026-12-31T09:55:00.000Z',
}));

vi.mock('@/lib/automaticBatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/automaticBatch')>();
  return {
    ...actual,
    resolveCachedOrEstimatedLeg: vi.fn(),
    selectBestSecondOrderOffer: mocks.selectBestSecondOrderOffer,
  };
});

vi.mock('@/lib/riderPush', () => ({
  notifyRiderOfHoldOffer: mocks.notifyRiderOfHoldOffer,
}));

import {
  alertRiderOnHoldOffer,
  evaluateHoldOfferForRider,
  runBatchHoldEligibilitySweep,
} from '@/lib/batchHoldAlerts';

interface QueryResult {
  data?: unknown;
  error?: unknown;
}

const queues = new Map<string, QueryResult[]>();
const rpcQueue: Record<string, QueryResult[]> = {};
const deletedFrom: string[] = [];

function queue(table: string, ...results: QueryResult[]): void {
  const list = queues.get(table) ?? [];
  list.push(...results);
  queues.set(table, list);
}

function queueRpc(name: string, ...results: QueryResult[]): void {
  const list = rpcQueue[name] ?? [];
  list.push(...results);
  rpcQueue[name] = list;
}

function makeBuilder(table: string) {
  const list = queues.get(table);
  const result: QueryResult = list?.shift() ?? { data: null, error: null };
  const builder: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'not', 'is', 'in', 'order', 'limit']) {
    builder[method] = () => builder;
  }
  builder.single = () => Promise.resolve(result);
  builder.maybeSingle = () => Promise.resolve(result);
  builder.insert = () => Promise.resolve(result);
  builder.delete = () => {
    deletedFrom.push(table);
    return builder;
  };
  builder.then = (
    resolve: (value: QueryResult) => unknown,
    reject: (reason: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return builder;
}

const NOW = Date.parse('2026-12-31T10:00:00.000Z');
const OFFER = {
  activeOrderId: 'active-1',
  candidateOrderId: 'candidate-1',
  firstOrderId: 'active-1',
  secondOrderId: 'candidate-1',
  holdMode: true,
  kitchenWaitMinutes: 5,
};

function activeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'active-1',
    order_status: 'preparing',
    rider_id: 'rider-1',
    restaurant_id: 'restaurant-1',
    batch_id: null,
    lat: 12.98,
    lng: 77.59,
    distance_km: 2,
    duration_seconds: 300,
    prep_deadline: new Date(NOW + 3 * 60_000).toISOString(),
    created_at: new Date(NOW - 10 * 60_000).toISOString(),
    restaurant_arrived_at: new Date(NOW - 60_000).toISOString(),
    restaurant_arrival_lat: 12.97,
    restaurant_arrival_lng: 77.59,
    batching_suppressed_at: null,
    ...overrides,
  };
}

function riderRow(overrides: Record<string, unknown> = {}) {
  return {
    is_online: true,
    is_active: true,
    outstanding_penalty_debt: 0,
    order_returns: [],
    current_location: { lat: 12.97, lng: 77.59 },
    location_updated_at: new Date().toISOString(),
    ...overrides,
  };
}

function candidateRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'candidate-1',
    order_status: 'preparing',
    rider_id: null,
    restaurant_id: 'restaurant-1',
    batch_id: null,
    lat: 12.975,
    lng: 77.595,
    distance_km: 0.6,
    duration_seconds: 180,
    prep_deadline: new Date(NOW + 4 * 60_000).toISOString(),
    created_at: new Date(NOW - 8 * 60_000).toISOString(),
    restaurant_arrived_at: null,
    restaurant_arrival_lat: null,
    restaurant_arrival_lng: null,
    batching_suppressed_at: null,
    ...overrides,
  };
}

function queueEvaluation(opts: {
  rider?: Record<string, unknown>;
  active?: Record<string, unknown> | null;
  candidates?: Array<Record<string, unknown>>;
} = {}): void {
  queue('riders', { data: riderRow(opts.rider), error: null });
  if (opts.active === null) {
    queue('orders', { data: [], error: null });
  } else {
    queue('orders', { data: [activeRow(opts.active)], error: null });
  }
  queue('orders', { data: opts.candidates ?? [candidateRow()], error: null });
  queue('order_pickup_codes', { data: [], error: null });
  queue('rider_offer_rejections', { data: [], error: null });
}

beforeEach(() => {
  vi.clearAllMocks();
  queues.clear();
  deletedFrom.length = 0;
  for (const key of Object.keys(rpcQueue)) delete rpcQueue[key];
  mocks.from.mockImplementation((table: string) => makeBuilder(table));
  mocks.rpc.mockImplementation((name: string) => {
    const list = rpcQueue[name];
    const result = list?.shift() ?? { data: null, error: null };
    return Promise.resolve(result);
  });
  mocks.isAutomaticBatchingEnabled.mockResolvedValue(true);
  mocks.resolveRiderProfileLock.mockReturnValue({ locked: false });
  mocks.isRiderAtRestaurantForHold.mockReturnValue(true);
  mocks.selectBestSecondOrderOffer.mockImplementation((args: { activeOrder: { id: string } }) => ({
    ...OFFER,
    activeOrderId: args.activeOrder.id,
  }));
  mocks.notifyRiderOfHoldOffer.mockResolvedValue(true);
});

describe('evaluateHoldOfferForRider', () => {
  it('returns a hold-mode offer for an arrived eligible rider', async () => {
    queueEvaluation();
    const result = await evaluateHoldOfferForRider('rider-1');
    expect(result.eligible).toBe(true);
    expect(result.offer?.holdMode).toBe(true);
    expect(result.offer?.activeOrderId).toBe('active-1');
    expect(mocks.isRiderAtRestaurantForHold).toHaveBeenCalledWith(
      expect.objectContaining({ restaurant: { lat: 12.97, lng: 77.59 } }),
    );
  });

  it('fails closed when automatic batching is disabled', async () => {
    mocks.isAutomaticBatchingEnabled.mockResolvedValue(false);
    const result = await evaluateHoldOfferForRider('rider-1');
    expect(result).toEqual({ eligible: false, offer: null, reason: 'batching_disabled' });
    expect(mocks.from).not.toHaveBeenCalled();
  });

  it('refuses offline, locked and absent riders', async () => {
    queueEvaluation({ rider: { is_online: false } });
    expect(await evaluateHoldOfferForRider('rider-1')).toEqual({
      eligible: false,
      offer: null,
      reason: 'rider_offline',
    });

    mocks.resolveRiderProfileLock.mockReturnValue({ locked: true });
    queueEvaluation();
    expect(await evaluateHoldOfferForRider('rider-1')).toEqual({
      eligible: false,
      offer: null,
      reason: 'rider_locked',
    });
    mocks.resolveRiderProfileLock.mockReturnValue({ locked: false });

    queue('riders', { data: null, error: { message: 'missing' } });
    expect(await evaluateHoldOfferForRider('rider-1')).toEqual({
      eligible: false,
      offer: null,
      reason: 'rider_not_found',
    });
  });

  it('requires a single active order and arrival at the restaurant', async () => {
    queueEvaluation({ active: null });
    expect(await evaluateHoldOfferForRider('rider-1')).toEqual({
      eligible: false,
      offer: null,
      reason: 'not_single_active',
    });

    mocks.isRiderAtRestaurantForHold.mockReturnValue(false);
    queueEvaluation();
    expect(await evaluateHoldOfferForRider('rider-1')).toEqual({
      eligible: false,
      offer: null,
      reason: 'not_at_restaurant',
    });
  });

  it('reports no_candidate and no_compatible_offer without creating anything', async () => {
    queueEvaluation({ candidates: [] });
    expect(await evaluateHoldOfferForRider('rider-1')).toEqual({
      eligible: false,
      offer: null,
      reason: 'no_candidate',
    });

    mocks.selectBestSecondOrderOffer.mockReturnValue(null);
    queueEvaluation();
    expect(await evaluateHoldOfferForRider('rider-1')).toEqual({
      eligible: false,
      offer: null,
      reason: 'no_compatible_offer',
    });
  });
});

describe('alertRiderOnHoldOffer', () => {
  it('records the dedupe row and sends one targeted push', async () => {
    queueEvaluation();
    queue('batch_hold_offer_alerts', { data: null, error: null });
    queue('batch_hold_offer_alerts', { data: null, error: null });

    const result = await alertRiderOnHoldOffer('rider-1', 'arrival');
    expect(result).toEqual({ alertSent: true, eligible: true, deduped: false });
    expect(mocks.notifyRiderOfHoldOffer).toHaveBeenCalledTimes(1);
    expect(mocks.notifyRiderOfHoldOffer).toHaveBeenCalledWith(
      'rider-1',
      expect.objectContaining({ activeOrderId: 'active-1', holdMode: true }),
    );
  });

  it('dedupes when the alert row already exists', async () => {
    queueEvaluation();
    queue('batch_hold_offer_alerts', { data: { rider_id: 'rider-1' }, error: null });

    const result = await alertRiderOnHoldOffer('rider-1', 'scheduled');
    expect(result).toEqual({ alertSent: false, eligible: true, deduped: true });
    expect(mocks.notifyRiderOfHoldOffer).not.toHaveBeenCalled();
  });

  it('dedupes on a concurrent unique-constraint insert race without pushing', async () => {
    queueEvaluation();
    queue('batch_hold_offer_alerts', { data: null, error: null });
    queue('batch_hold_offer_alerts', { data: null, error: { code: '23505', message: 'duplicate' } });

    const result = await alertRiderOnHoldOffer('rider-1', 'scheduled');
    expect(result).toEqual({ alertSent: false, eligible: true, deduped: true });
    expect(mocks.notifyRiderOfHoldOffer).not.toHaveBeenCalled();
  });

  it('releases the dedupe row when the push fails so the next sweep retries', async () => {
    mocks.notifyRiderOfHoldOffer.mockResolvedValueOnce(false);
    queueEvaluation();
    queue('batch_hold_offer_alerts', { data: null, error: null });
    queue('batch_hold_offer_alerts', { data: null, error: null });
    queue('batch_hold_offer_alerts', { data: null, error: null });

    const first = await alertRiderOnHoldOffer('rider-1', 'scheduled');
    expect(first).toEqual({ alertSent: false, eligible: true, deduped: false });
    expect(deletedFrom).toContain('batch_hold_offer_alerts');

    queueEvaluation();
    queue('batch_hold_offer_alerts', { data: null, error: null });
    queue('batch_hold_offer_alerts', { data: null, error: null });

    const second = await alertRiderOnHoldOffer('rider-1', 'scheduled');
    expect(second).toEqual({ alertSent: true, eligible: true, deduped: false });
    expect(mocks.notifyRiderOfHoldOffer).toHaveBeenCalledTimes(2);
  });

  it('returns the ineligibility reason without pushing', async () => {
    mocks.isAutomaticBatchingEnabled.mockResolvedValue(false);
    const result = await alertRiderOnHoldOffer('rider-1', 'arrival');
    expect(result).toEqual({
      alertSent: false,
      eligible: false,
      deduped: false,
      reason: 'batching_disabled',
    });
    expect(mocks.notifyRiderOfHoldOffer).not.toHaveBeenCalled();
  });
});

describe('runBatchHoldEligibilitySweep', () => {
  it('resolves expired holds then alerts deduped eligible riders', async () => {
    queueRpc('resolve_expired_batch_holds', { data: 2, error: null });
    queue('orders', {
      data: [
        { rider_id: 'rider-1' },
        { rider_id: 'rider-1' },
        { rider_id: 'rider-2' },
      ],
      error: null,
    });
    // rider-1 eligible + alert
    queueEvaluation();
    queue('batch_hold_offer_alerts', { data: null, error: null });
    queue('batch_hold_offer_alerts', { data: null, error: null });
    // rider-2 offline
    queue('riders', { data: riderRow({ is_online: false }), error: null });

    const summary = await runBatchHoldEligibilitySweep();
    expect(mocks.rpc).toHaveBeenCalledWith('resolve_expired_batch_holds', { p_limit: 200 });
    expect(summary).toEqual({
      expiredResolved: 2,
      ridersChecked: 2,
      eligible: 1,
      alertsSent: 1,
      deduped: 0,
      errors: 0,
    });
    expect(mocks.notifyRiderOfHoldOffer).toHaveBeenCalledTimes(1);
    expect(mocks.notifyRiderOfHoldOffer.mock.calls[0][0]).toBe('rider-1');
  });

  it('returns an error summary when the arrived-orders query fails', async () => {
    queueRpc('resolve_expired_batch_holds', { data: 0, error: null });
    queue('orders', { data: null, error: { message: 'boom' } });

    const summary = await runBatchHoldEligibilitySweep();
    expect(summary.expiredResolved).toBe(0);
    expect(summary.ridersChecked).toBe(0);
    expect(summary.errors).toBe(1);
  });

  it('continues the sweep when the resolver RPC errors', async () => {
    queueRpc('resolve_expired_batch_holds', { data: null, error: { message: 'rpc failed' } });
    queue('orders', { data: [], error: null });

    const summary = await runBatchHoldEligibilitySweep();
    expect(summary.expiredResolved).toBe(0);
    expect(summary.errors).toBe(0);
    expect(mocks.from).toHaveBeenCalledWith('orders');
  });
});

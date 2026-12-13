import { describe, it, expect, beforeEach, vi } from 'vitest';
import { encodePolyline } from '@/lib/polyline';
import { haversineKm, ROAD_FACTOR_KM } from '@/lib/batch';

const hoisted = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: hoisted.from, rpc: hoisted.rpc },
}));

import { recordRiderLocation } from '@/lib/riderLocationWrite';

interface QueryResult {
  data: unknown;
  error: { message: string } | null;
}

function ordersQuery(result: QueryResult): Record<string, unknown> {
  const builder: Record<string, unknown> = {};
  builder.select = vi.fn(() => builder);
  builder.eq = vi.fn(() => builder);
  (builder as { then: (resolve: (v: QueryResult) => void) => void }).then = (resolve) => resolve(result);
  return builder;
}

function riderQuery(result: QueryResult): Record<string, unknown> {
  const builder: Record<string, unknown> = {};
  builder.select = vi.fn(() => builder);
  builder.eq = vi.fn(() => builder);
  builder.maybeSingle = vi.fn(async () => result);
  return builder;
}

/** Existing cases start with no trusted previous ping (VC-5.3 first-ping path). */
function routeTables(ordersBuilder: Record<string, unknown>, rider: QueryResult = { data: null, error: null }) {
  hoisted.from.mockImplementation((table: string) =>
    table === 'riders' ? riderQuery(rider) : ordersBuilder,
  );
}

const ROUTE = encodePolyline([
  { lat: 24.78, lng: 85.0 },
  { lat: 24.79, lng: 85.01 },
  { lat: 24.8, lng: 85.02 },
]);

describe('recordRiderLocation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // db_now() is the writer's clock source; record_rider_location is the write.
    hoisted.rpc.mockImplementation(async (fn: string) =>
      fn === 'db_now'
        ? { data: new Date().toISOString(), error: null }
        : { error: null },
    );
  });

  it('calls the RPC with no stamps when the rider has no active order', async () => {
    routeTables(ordersQuery({ data: [], error: null }));

    const result = await recordRiderLocation('rider-1', 24.79, 85.01);

    expect(result).toEqual({ success: true });
    expect(hoisted.rpc).toHaveBeenCalledWith('record_rider_location', {
      p_rider_id: 'rider-1',
      p_lat: 24.79,
      p_lng: 85.01,
      p_order_stamps: [],
    });
  });

  it('computes an eta stamp for an active order with a stored route', async () => {
    routeTables(
      ordersQuery({
        data: [{ id: 'order-1', route_polyline: ROUTE, duration_seconds: 600, distance_km: 2.2 }],
        error: null,
      }),
    );

    const result = await recordRiderLocation('rider-1', 24.78, 85.0);

    expect(result).toEqual({ success: true });
    expect(hoisted.rpc).toHaveBeenCalledWith('record_rider_location', {
      p_rider_id: 'rider-1',
      p_lat: 24.78,
      p_lng: 85.0,
      p_order_stamps: [{ order_id: 'order-1', eta_minutes: expect.any(Number) }],
    });
  });

  it('skips orders that have no stored route and no destination coordinates', async () => {
    routeTables(
      ordersQuery({
        data: [{ id: 'order-1', route_polyline: null, duration_seconds: 600, distance_km: 2.2, lat: null, lng: null }],
        error: null,
      }),
    );

    await recordRiderLocation('rider-1', 24.79, 85.01);

    expect(hoisted.rpc).toHaveBeenCalledWith(
      'record_rider_location',
      expect.objectContaining({ p_order_stamps: [] }),
    );
  });

  it('falls back to a straight-line ETA when the order has no stored route', async () => {
    routeTables(
      ordersQuery({
        data: [{ id: 'order-1', route_polyline: null, duration_seconds: 600, distance_km: 2.2, lat: 24.8, lng: 85.02 }],
        error: null,
      }),
    );

    const avgSpeedKmh = 2.2 / (600 / 3600);
    const km = haversineKm({ lat: 24.78, lng: 85.0 }, { lat: 24.8, lng: 85.02 }) * ROAD_FACTOR_KM;
    const expectedEta = Math.max(1, Math.ceil((km / avgSpeedKmh) * 60));

    const result = await recordRiderLocation('rider-1', 24.78, 85.0);

    expect(result).toEqual({ success: true });
    expect(hoisted.rpc).toHaveBeenCalledWith('record_rider_location', {
      p_rider_id: 'rider-1',
      p_lat: 24.78,
      p_lng: 85.0,
      p_order_stamps: [{ order_id: 'order-1', eta_minutes: expectedEta }],
    });
  });

  it('uses the assumed two-wheeler speed for the fallback when the order has no trip metrics', async () => {
    routeTables(
      ordersQuery({
        data: [{ id: 'order-1', route_polyline: null, duration_seconds: null, distance_km: null, lat: 24.8, lng: 85.02 }],
        error: null,
      }),
    );

    const km = haversineKm({ lat: 24.78, lng: 85.0 }, { lat: 24.8, lng: 85.02 }) * ROAD_FACTOR_KM;
    const expectedEta = Math.max(1, Math.ceil((km / 22) * 60));

    await recordRiderLocation('rider-1', 24.78, 85.0);

    expect(hoisted.rpc).toHaveBeenCalledWith(
      'record_rider_location',
      expect.objectContaining({
        p_order_stamps: [{ order_id: 'order-1', eta_minutes: expectedEta }],
      }),
    );
  });

  it('returns an error when the active-order read fails', async () => {
    routeTables(ordersQuery({ data: null, error: { message: 'read boom' } }));

    const result = await recordRiderLocation('rider-1', 24.79, 85.01);

    expect(result).toEqual({ success: false, error: 'read boom' });
    expect(hoisted.rpc).not.toHaveBeenCalledWith('record_rider_location', expect.anything());
  });

  it('returns an error when the RPC fails', async () => {
    routeTables(ordersQuery({ data: [], error: null }));
    hoisted.rpc.mockImplementation(async (fn: string) =>
      fn === 'record_rider_location'
        ? { error: { message: 'rpc boom' } }
        : { data: new Date().toISOString(), error: null },
    );

    const result = await recordRiderLocation('rider-1', 24.79, 85.01);

    expect(result).toEqual({ success: false, error: 'rpc boom' });
  });

  it('accepts an unchanged same-point ping 60 s after the previous fix (S3 stationary heartbeat)', async () => {
    // A parked rider's heartbeat re-uploads the identical position; the server
    // must keep accepting it (zero distance is never impossible travel).
    const prevStamp = new Date(Date.now() - 60_000).toISOString();
    routeTables(
      ordersQuery({ data: [], error: null }),
      { data: { current_location: { lat: 24.79, lng: 85.01 }, location_updated_at: prevStamp }, error: null },
    );

    const result = await recordRiderLocation('rider-1', 24.79, 85.01);

    expect(result).toEqual({ success: true });
    expect(hoisted.rpc).toHaveBeenCalledWith('record_rider_location', {
      p_rider_id: 'rider-1',
      p_lat: 24.79,
      p_lng: 85.01,
      p_order_stamps: [],
    });
  });

  it('still rejects a genuinely impossible jump between pings', async () => {
    // Same seam, opposite case: acceptance of stationary heartbeats must not
    // mean the spoofing guard went away.
    const prevStamp = new Date(Date.now() - 60_000).toISOString();
    routeTables(
      ordersQuery({ data: [], error: null }),
      { data: { current_location: { lat: 24.89, lng: 85.11 }, location_updated_at: prevStamp }, error: null },
    );

    const result = await recordRiderLocation('rider-1', 24.79, 85.01);

    expect(result).toEqual({
      success: false,
      rejected: true,
      error: 'Location update rejected: impossible travel speed',
    });
    expect(hoisted.rpc).not.toHaveBeenCalledWith('record_rider_location', expect.anything());
  });

  it('stores a sub-25 m move on the next cadence tick (slow mover)', async () => {
    const prevStamp = new Date(Date.now() - 10_000).toISOString();
    routeTables(
      ordersQuery({ data: [], error: null }),
      { data: { current_location: { lat: 24.8, lng: 85.0 }, location_updated_at: prevStamp }, error: null },
    );

    // ~11 m step: below the old native/web 25 m gate, well inside 120 km/h.
    const result = await recordRiderLocation('rider-1', 24.8001, 85.0);

    expect(result).toEqual({ success: true });
    expect(hoisted.rpc).toHaveBeenCalledWith('record_rider_location', {
      p_rider_id: 'rider-1',
      p_lat: 24.8001,
      p_lng: 85.0,
      p_order_stamps: [],
    });
  });

  it('accepts the next legitimate fix one cadence after a rejected ping', async () => {
    const prevStamp = new Date(Date.now() - 10_000).toISOString();
    routeTables(
      ordersQuery({ data: [], error: null }),
      { data: { current_location: { lat: 24.8, lng: 85.0 }, location_updated_at: prevStamp }, error: null },
    );

    const rejected = await recordRiderLocation('rider-1', 24.9, 85.1);
    expect(rejected.rejected).toBe(true);
    expect(hoisted.rpc).not.toHaveBeenCalledWith('record_rider_location', expect.anything());

    // Next accepted-position sample: the client keeps its cadence, so the
    // legitimate fix a few metres away is written on the very next tick.
    const accepted = await recordRiderLocation('rider-1', 24.8001, 85.0);

    expect(accepted).toEqual({ success: true });
    expect(hoisted.rpc).toHaveBeenCalledWith('record_rider_location', {
      p_rider_id: 'rider-1',
      p_lat: 24.8001,
      p_lng: 85.0,
      p_order_stamps: [],
    });
  });

  it('uses the DB clock so an app clock behind the stored stamp cannot wedge the guard', async () => {
    const dbNow = Date.now();
    const prevStamp = new Date(dbNow - 10_000).toISOString();
    routeTables(
      ordersQuery({ data: [], error: null }),
      { data: { current_location: { lat: 24.8, lng: 85.0 }, location_updated_at: prevStamp }, error: null },
    );
    // App server clock is two minutes behind the DB; the old writer computed a
    // negative interval and rejected every >50 m fix forever.
    const appClockSpy = vi.spyOn(Date, 'now').mockReturnValue(dbNow - 120_000);
    hoisted.rpc.mockImplementation(async (fn: string) =>
      fn === 'db_now'
        ? { data: new Date(dbNow).toISOString(), error: null }
        : { error: null },
    );

    // ~111 m in the DB's 10 s (≈40 km/h) is plausible. The old writer used the
    // skewed app clock, saw a negative interval and rejected every >50 m fix.
    const result = await recordRiderLocation('rider-1', 24.801, 85.0);

    appClockSpy.mockRestore();

    expect(result).toEqual({ success: true });
    expect(hoisted.rpc).toHaveBeenCalledWith('record_rider_location', {
      p_rider_id: 'rider-1',
      p_lat: 24.801,
      p_lng: 85.0,
      p_order_stamps: [],
    });
  });

  it('re-anchors after the bounded anchor age, so a teleport cannot freeze the writer past it', async () => {
    const prevStamp = new Date(Date.now() - 90_000).toISOString();
    routeTables(
      ordersQuery({ data: [], error: null }),
      { data: { current_location: { lat: 24.8, lng: 85.0 }, location_updated_at: prevStamp }, error: null },
    );

    // 2.02 km in 90 s is still >120 km/h; the anchor has expired, so the fix
    // becomes the new trusted anchor instead of freezing for another minute.
    const result = await recordRiderLocation('rider-1', 24.8, 85.02);

    expect(result).toEqual({ success: true });
    expect(hoisted.rpc).toHaveBeenCalledWith('record_rider_location', {
      p_rider_id: 'rider-1',
      p_lat: 24.8,
      p_lng: 85.02,
      p_order_stamps: [],
    });
  });
});


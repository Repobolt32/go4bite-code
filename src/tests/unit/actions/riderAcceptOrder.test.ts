import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/lib/auth', () => ({
  verifyAdminSession: vi.fn(async () => ({ success: true })),
  verifyRiderToken: vi.fn(async () => ({
    success: true,
    session: { id: '22222222-2222-4222-8222-222222222222', phone: '9999999999', name: 'Rider' },
  })),
  verifyRiderSession: vi.fn(async () => ({ success: true })),
  signRiderSession: vi.fn(async () => 'token'),
}));
vi.mock('@/lib/validation', () => ({
  isValidUUID: (id: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id),
  isValidLatLng: () => true,
  getRestoCoordinates: () => ({ lat: 24.79, lng: 79.35 }),
}));
vi.mock('@/lib/supabaseAdmin', () => ({
  supabaseAdmin: { from: vi.fn() },
}));
vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: vi.fn(async () => null),
  getGoogleMapsTripRouteData: vi.fn(async () => null),
}));

import { acceptOrder } from '@/app/actions/riderActions.server';
import { getGoogleMapsRouteData, getGoogleMapsTripRouteData } from '@/lib/distanceRoutes';
import { estimateRoadRoute } from '@/lib/batch';
import { clearTripRouteCaches } from '@/lib/tripRouteCache';
import { supabaseAdmin } from '@/lib/supabaseAdmin';

const RIDER_ID = '22222222-2222-4222-8222-222222222222';
const ORDER_ID = '33333333-3333-4333-8333-333333333333';
const RESTO = { lat: 24.79, lng: 79.35 };
const in30min = new Date(Date.now() + 30 * 60 * 1000).toISOString();
const nowIso = new Date().toISOString();

interface QueryFinal {
  data: unknown;
  error: unknown;
}

function makeQuery(final: QueryFinal) {
  const stub: Record<string, unknown> = {};
  for (const m of ['select', 'eq', 'is', 'in', 'not', 'order', 'limit']) {
    stub[m] = vi.fn(() => stub);
  }
  stub.update = vi.fn(() => stub);
  stub.single = vi.fn(async () => final);
  (stub as { then: (r: (f: QueryFinal) => void) => void }).then = (resolve) => {
    resolve(final);
  };
  return stub;
}

function programFirstAcceptPath(updatePayloadSpy?: (p: Record<string, unknown>) => void) {
  const ordersResults: Array<QueryFinal | (() => QueryFinal)> = [
    { data: { rider_id: null, rapido_booked_at: null }, error: null }, // existing check
    {
      data: {
        distance_km: null,
        duration_seconds: null,
        lat: 24.81,
        lng: 79.36,
        prep_deadline: in30min,
        created_at: nowIso,
        rider_earning: null,
      },
      error: null,
    }, // order fetch
    { data: [], error: null }, // active orders list
    () => ({
      data: [{ id: ORDER_ID }],
      error: null,
    }), // final FCFS update
  ];
  vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
    if (table === 'riders') {
      return makeQuery({
        data: { id: RIDER_ID, phone: '9999999999', is_online: true, is_active: true },
        error: null,
      });
    }
    if (table === 'orders') {
      const next = ordersResults.shift();
      if (!next) throw new Error('unexpected extra orders query');
      if (typeof next === 'function') {
        const chain = makeQuery({ data: null, error: null });
        chain.update = vi.fn((payload: Record<string, unknown>) => {
          updatePayloadSpy?.(payload);
          return makeQuery(next());
        });
        return chain;
      }
      return makeQuery(next);
    }
    throw new Error(`unexpected table: ${table}`);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  clearTripRouteCaches();
});

async function acceptTokenOrder() {
  return acceptOrder('session-token', ORDER_ID, RIDER_ID);
}

describe('rider acceptOrder (BUG-060)', () => {
  it('first-order accept with missing route fields uses local estimate — zero Google calls', async () => {
    let capturedUpdate: Record<string, unknown> | null = null;
    programFirstAcceptPath((payload) => {
      capturedUpdate = payload;
    });
    const res = await acceptTokenOrder();
    expect(res.success).toBe(true);
    expect(getGoogleMapsRouteData).not.toHaveBeenCalled();
    expect(getGoogleMapsTripRouteData).not.toHaveBeenCalled();
    const expected = estimateRoadRoute(RESTO, { lat: 24.81, lng: 79.36 });
    expect((res as unknown as { distanceKm: number }).distanceKm).toBe(expected.distanceKm);
    expect(capturedUpdate as Record<string, unknown> | null).not.toBeNull();
    expect((capturedUpdate as unknown as Record<string, unknown>).rider_id).toBe(RIDER_ID);
  });

  it('accepts a preparing first order unchanged', async () => {
    const results: QueryFinal[] = [
      { data: { rider_id: null, rapido_booked_at: null }, error: null },
      {
        data: {
          distance_km: 2,
          duration_seconds: 600,
          lat: 24.81,
          lng: 79.36,
          prep_deadline: in30min,
          created_at: nowIso,
          rider_earning: 20,
        },
        error: null,
      },
      { data: [], error: null },
      { data: [{ id: ORDER_ID }], error: null },
    ];
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'riders') {
        return makeQuery({
          data: { id: RIDER_ID, phone: '9999999999', is_online: true, is_active: true },
          error: null,
        });
      }
      if (table === 'orders') {
        return makeQuery(results.shift() ?? { data: null, error: null });
      }
      throw new Error(`unexpected table: ${table}`);
    });
    const res = await acceptTokenOrder();
    expect(res.success).toBe(true);
  });

  it('rejects a second active order accept with 1 active order — no Google calls and no update', async () => {
    const ordersResults: QueryFinal[] = [
      { data: { rider_id: null, rapido_booked_at: null }, error: null },
      {
        data: {
          distance_km: null,
          duration_seconds: null,
          lat: 24.81,
          lng: 79.36,
          prep_deadline: in30min,
          created_at: nowIso,
          rider_earning: null,
        },
        error: null,
      },
      {
        data: [
          {
            id: '44444444-4444-4444-8444-444444444444',
            lat: 24.8,
            lng: 79.35,
            distance_km: null,
            duration_seconds: null,
            prep_deadline: in30min,
            order_status: 'ready',
          },
        ],
        error: null,
      },
    ];
    let orderQueries = 0;
    vi.mocked(supabaseAdmin.from).mockImplementation((table: string) => {
      if (table === 'riders') {
        return makeQuery({
          data: { id: RIDER_ID, phone: '9999999999', is_online: true, is_active: true },
          error: null,
        });
      }
      if (table === 'orders') {
        orderQueries += 1;
        return makeQuery(ordersResults.shift() ?? { data: null, error: null });
      }
      throw new Error(`unexpected table: ${table}`);
    });
    const res = await acceptTokenOrder();
    expect(res.success).toBe(false);
    expect(res.error).toBe('You already have an active order. Accept a second-order offer or complete it first.');
    expect(orderQueries).toBe(3);
    expect(getGoogleMapsRouteData).not.toHaveBeenCalled();
    expect(getGoogleMapsTripRouteData).not.toHaveBeenCalled();
  });
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { NextRequest } from 'next/server';

const hoisted = vi.hoisted(() => ({
  verifyRiderToken: vi.fn(),
  readRiderDashboardData: vi.fn(),
}));

vi.mock('@/lib/auth', () => ({ verifyRiderToken: hoisted.verifyRiderToken }));
vi.mock('@/lib/riderDashboardRead', () => ({
  RIDER_DB_TIMEOUT_MS: 6_000,
  readRiderDashboardData: hoisted.readRiderDashboardData,
}));
vi.mock('@/lib/logger', () => ({
  logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { GET, dynamic } from '@/app/api/rider/dashboard/route';

const RIDER_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const OTHER_RIDER_ID = '11111111-2222-4333-8444-555555555555';

const samplePayload = {
  success: true,
  authExpired: false,
  stats: {
    totalDeliveries: 12,
    totalEarnings: 900,
    todayDeliveries: 2,
    todayEarnings: 140,
    todayDistanceKm: 5.5,
    weekDeliveries: 7,
    weekEarnings: 520,
    outstandingPenaltyDebt: 0,
  },
  activeOrders: [
    {
      id: '33333333-3333-4333-8333-333333333333',
      friendly_id: 'ORD-101',
      order_status: 'ready',
      customer_name: 'Riya',
      delivery_address: '10 Park Street',
      distance_km: 2.2,
      rider_earning: 40,
      lat: 24.79,
      lng: 85.01,
      manual_dispatch: false,
      batch_id: null,
      batch_index: null,
      rider_accepted_at: '2026-12-18T06:00:00.000Z',
      rider_id: RIDER_ID,
      delivery_code_required: true,
    },
  ],
  pendingReturns: [],
  penaltyNotice: null,
};

function makeRequest(query = '', headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://localhost/api/rider/dashboard${query}`, {
    method: 'GET',
    headers,
  });
}

describe('GET /api/rider/dashboard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.verifyRiderToken.mockResolvedValue({
      success: true,
      session: { id: RIDER_ID, name: 'Rider', phone: '9999999999' },
    });
    hoisted.readRiderDashboardData.mockResolvedValue(samplePayload);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('exports force-dynamic so dashboard polling is never cached', () => {
    expect(dynamic).toBe('force-dynamic');
  });

  it('returns 200 with the shared dashboard payload when token and riderId match', async () => {
    const res = await GET(
      makeRequest(`?riderId=${RIDER_ID}`, { authorization: 'Bearer valid-tok' }),
    );

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(samplePayload);
    expect(hoisted.verifyRiderToken).toHaveBeenCalledTimes(1);
    expect(hoisted.verifyRiderToken).toHaveBeenCalledWith('valid-tok');
    expect(hoisted.readRiderDashboardData).toHaveBeenCalledTimes(1);
    expect(hoisted.readRiderDashboardData).toHaveBeenCalledWith(RIDER_ID);
  });

  it('returns 200 when optional riderId query param is omitted', async () => {
    const res = await GET(makeRequest('', { authorization: 'Bearer valid-tok' }));

    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual(samplePayload);
    expect(hoisted.readRiderDashboardData).toHaveBeenCalledWith(RIDER_ID);
  });

  it('returns 401 when Authorization bearer token is missing', async () => {
    const res = await GET(makeRequest(`?riderId=${RIDER_ID}`));

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      success: false,
      authExpired: true,
      error: 'Unauthorized',
    });
    expect(hoisted.verifyRiderToken).not.toHaveBeenCalled();
    expect(hoisted.readRiderDashboardData).not.toHaveBeenCalled();
  });

  it('returns 401 when token verification fails', async () => {
    hoisted.verifyRiderToken.mockResolvedValueOnce({ success: false, error: 'Unauthorized' });

    const res = await GET(
      makeRequest(`?riderId=${RIDER_ID}`, { authorization: 'Bearer bad-tok' }),
    );

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toEqual({
      success: false,
      authExpired: true,
      error: 'Unauthorized',
    });
    expect(hoisted.readRiderDashboardData).not.toHaveBeenCalled();
  });

  it('returns 401 when riderId query param is invalid UUID or mismatches session id', async () => {
    const badUuidRes = await GET(
      makeRequest('?riderId=not-a-uuid', { authorization: 'Bearer valid-tok' }),
    );
    expect(badUuidRes.status).toBe(401);
    await expect(badUuidRes.json()).resolves.toEqual({
      success: false,
      authExpired: true,
      error: 'Unauthorized',
    });

    const mismatchRes = await GET(
      makeRequest(`?riderId=${OTHER_RIDER_ID}`, { authorization: 'Bearer valid-tok' }),
    );
    expect(mismatchRes.status).toBe(401);
    await expect(mismatchRes.json()).resolves.toEqual({
      success: false,
      authExpired: true,
      error: 'Unauthorized',
    });
    expect(hoisted.readRiderDashboardData).not.toHaveBeenCalled();
  });

  it('returns 503 with authExpired=false when token verification is temporarily unavailable', async () => {
    hoisted.verifyRiderToken.mockResolvedValueOnce({
      success: false,
      error: 'Service Unavailable',
      unavailable: true,
    });

    const res = await GET(
      makeRequest(`?riderId=${RIDER_ID}`, { authorization: 'Bearer valid-tok' }),
    );

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({
      success: false,
      authExpired: false,
      error: 'Dashboard refresh temporarily unavailable',
    });
    expect(hoisted.readRiderDashboardData).not.toHaveBeenCalled();
  });

  it('returns 503 with authExpired=false when token verification times out', async () => {
    vi.useFakeTimers();
    hoisted.verifyRiderToken.mockReturnValueOnce(new Promise(() => {}));

    const pending = GET(
      makeRequest(`?riderId=${RIDER_ID}`, { authorization: 'Bearer valid-tok' }),
    );
    await vi.advanceTimersByTimeAsync(6_000);
    const res = await pending;

    expect(res.status).toBe(503);
    await expect(res.json()).resolves.toEqual({
      success: false,
      authExpired: false,
      error: 'Dashboard refresh temporarily unavailable',
    });
    expect(hoisted.readRiderDashboardData).not.toHaveBeenCalled();
  });
});

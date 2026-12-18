import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));

const afterCallbacks: Array<() => Promise<void> | void> = [];
const afterMock = vi.fn((cb: () => Promise<void> | void) => {
  afterCallbacks.push(cb);
});
vi.mock('next/server', () => ({
  after: (cb: () => Promise<void> | void) => afterMock(cb),
}));

const sendNotification = vi.fn(async () => ({ statusCode: 201 }));
vi.mock('web-push', () => ({
  default: { sendNotification: (...a: unknown[]) => sendNotification(...(a as [])) },
}));

vi.mock('@/lib/auth', () => ({
  verifyAdminSession: vi.fn(async () => ({ success: true })),
}));
vi.mock('@/lib/supabaseAdmin', () => ({ supabaseAdmin: { from: vi.fn() } }));
vi.mock('@/lib/validation', () => ({
  isValidUUID: (s: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s),
  getRestoCoordinates: () => ({ lat: 24.79, lng: 79.35 }),
  isValidLatLng: () => false,
}));
vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: vi.fn(async () => null),
  getGoogleMapsTripRouteData: vi.fn(async () => null),
}));
vi.mock('@/lib/riderPayoutConfig', () => ({
  getRiderPayoutConfig: vi.fn(async () => ({ flatUpTo2Km: 20, perKmAbove2: 12 })),
}));
vi.mock('@/app/actions/ownerActions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/app/actions/ownerActions')>();
  return {
    ...actual,
    initiateRefund: vi.fn(async () => ({ success: true })),
  };
});
vi.mock('@/lib/logger', () => ({ logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { acceptOrder, markFoodReady } from '@/app/actions/ownerActions';
import { updateOrderStatus } from '@/app/actions/adminActions';

const fromMock = vi.mocked(supabaseAdmin.from);
const ORDER_ID = '11111111-1111-4111-8111-111111111111';

const WEB_SUB = {
  id: 'sub-1',
  rider_id: 'rider-1',
  platform: 'web',
  token: 'https://push.example/sub-1',
  p256dh: 'p256dh-key',
  auth: 'auth-key',
};

function makeQuery(outcome: { data?: unknown; error?: unknown }) {
  const q = {
    select: vi.fn(() => q),
    eq: vi.fn(() => q),
    update: vi.fn(() => q),
    single: vi.fn(async () => outcome),
    maybeSingle: vi.fn(async () => outcome),
  };
  return q;
}

function makePushSubsQuery(outcome: { data?: unknown; error?: unknown }) {
  const errQ = makeQuery({ data: { error_count: 0 }, error: null });
  return {
    select: vi.fn((cols?: string) => {
      if (cols === 'error_count') return errQ;
      return Promise.resolve(outcome);
    }),
    update: vi.fn(() => errQ),
    eq: errQ.eq,
  };
}

beforeEach(() => {
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = 'B-public';
  process.env.VAPID_PRIVATE_KEY = 'priv';
  afterCallbacks.length = 0;
  afterMock.mockClear();
  sendNotification.mockClear();
  sendNotification.mockResolvedValue({ statusCode: 201 });
  fromMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('acceptOrder triggers rider push', () => {
  it('schedules via after() and notifies once after a successful transition to preparing', async () => {
    const settingsQ = makeQuery({ data: { prep_time_minutes: 20 } });
    const orderQ = makeQuery({ data: { id: ORDER_ID, order_status: 'confirmed', lat: 24.81, lng: 79.36, distance_km: 3.9, duration_seconds: 600, created_at: new Date(Date.now() - 60_000).toISOString(), paid_at: null, payment_method: 'online' } });
    const updateQ = makeQuery({ data: { id: ORDER_ID, order_status: 'preparing' } });
    const pushOrderQ = makeQuery({ data: { id: ORDER_ID, payment_method: 'online', total_amount: 500, distance_km: 3.9 } });
    const subsQ = makePushSubsQuery({ data: [WEB_SUB], error: null });
    let ordersCall = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'restaurant_settings') return settingsQ as never;
      if (table === 'push_subscriptions') return subsQ as never;
      if (table === 'orders') {
        const idx = ordersCall++;
        if (idx === 0) return orderQ as never;
        if (idx === 1) return updateQ as never;
        return pushOrderQ as never;
      }
      return makeQuery({ data: null }) as never;
    });

    const res = await acceptOrder(ORDER_ID);
    expect(res.success).toBe(true);
    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(sendNotification).not.toHaveBeenCalled();

    await afterCallbacks[0]();
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('does not fail acceptOrder when the scheduled push rejects', async () => {
    const settingsQ = makeQuery({ data: { prep_time_minutes: 20 } });
    const orderQ = makeQuery({ data: { id: ORDER_ID, order_status: 'confirmed', lat: 24.81, lng: 79.36, distance_km: 3.9, duration_seconds: 600, created_at: new Date(Date.now() - 60_000).toISOString(), paid_at: null, payment_method: 'online' } });
    const updateQ = makeQuery({ data: { id: ORDER_ID, order_status: 'preparing' } });
    const pushOrderQ = makeQuery({ data: { id: ORDER_ID, payment_method: 'online', total_amount: 500, distance_km: 3.9 } });
    const subsQ = makePushSubsQuery({ data: [WEB_SUB], error: null });
    let ordersCall = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'restaurant_settings') return settingsQ as never;
      if (table === 'push_subscriptions') return subsQ as never;
      if (table === 'orders') {
        const idx = ordersCall++;
        if (idx === 0) return orderQ as never;
        if (idx === 1) return updateQ as never;
        return pushOrderQ as never;
      }
      return makeQuery({ data: null }) as never;
    });
    sendNotification.mockRejectedValueOnce(new Error('provider down'));

    const res = await acceptOrder(ORDER_ID);
    expect(res.success).toBe(true);
    expect(afterMock).toHaveBeenCalledTimes(1);
    await expect(afterCallbacks[0]()).resolves.toBeUndefined();
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('does not schedule or notify when the accept write fails', async () => {
    const settingsQ = makeQuery({ data: { prep_time_minutes: 20 } });
    const orderQ = makeQuery({ data: { id: ORDER_ID, order_status: 'confirmed', lat: 24.81, lng: 79.36, distance_km: 3.9, duration_seconds: 600, created_at: new Date(Date.now() - 60_000).toISOString(), paid_at: null, payment_method: 'online' } });
    const updateQ = makeQuery({ data: null });
    let call = 0;
    fromMock.mockImplementation(() => (call++ === 0 ? orderQ : call === 1 ? settingsQ : updateQ) as never);

    const res = await acceptOrder(ORDER_ID);
    expect(res.success).toBe(false);
    expect(afterMock).not.toHaveBeenCalled();
    expect(sendNotification).not.toHaveBeenCalled();
  });
});

describe('markFoodReady triggers rider push', () => {
  it('schedules via after() and notifies once after a successful transition to ready', async () => {
    const fetchQ = makeQuery({ data: { id: ORDER_ID, order_status: 'preparing' } });
    const updateQ = makeQuery({ data: { id: ORDER_ID, order_status: 'ready' } });
    const pushOrderQ = makeQuery({ data: { id: ORDER_ID, payment_method: 'online', total_amount: 500, distance_km: 3.9 } });
    const subsQ = makePushSubsQuery({ data: [WEB_SUB], error: null });
    let ordersCall = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'push_subscriptions') return subsQ as never;
      const idx = ordersCall++;
      if (idx === 0) return fetchQ as never;
      if (idx === 1) return updateQ as never;
      return pushOrderQ as never;
    });

    const res = await markFoodReady(ORDER_ID);
    expect(res.success).toBe(true);
    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(sendNotification).not.toHaveBeenCalled();

    await afterCallbacks[0]();
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('does not notify when the order is not preparing', async () => {
    const fetchQ = makeQuery({ data: { id: ORDER_ID, order_status: 'confirmed' } });
    fromMock.mockImplementation(() => fetchQ as never);

    const res = await markFoodReady(ORDER_ID);
    expect(res.success).toBe(false);
    expect(afterMock).not.toHaveBeenCalled();
    expect(sendNotification).not.toHaveBeenCalled();
  });
});

describe('updateOrderStatus (admin) triggers rider push', () => {
  it('schedules via after() and notifies once when an admin moves confirmed → preparing', async () => {
    const fetchQ = makeQuery({ data: { order_status: 'confirmed', payment_status: 'paid', payment_method: 'cod', batch_id: null } });
    const updateQ = makeQuery({ data: { id: ORDER_ID, payment_status: 'paid' } });
    const pushOrderQ = makeQuery({ data: { id: ORDER_ID, payment_method: 'cod', total_amount: 500, distance_km: 3.9 } });
    const subsQ = makePushSubsQuery({ data: [WEB_SUB], error: null });
    let ordersCall = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'push_subscriptions') return subsQ as never;
      const idx = ordersCall++;
      if (idx === 0) return fetchQ as never;
      if (idx === 1) return updateQ as never;
      return pushOrderQ as never;
    });

    const res = await updateOrderStatus(ORDER_ID, 'preparing');
    expect(res.success).toBe(true);
    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(sendNotification).not.toHaveBeenCalled();

    await afterCallbacks[0]();
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('schedules via after() and notifies once when an admin moves preparing → ready', async () => {
    const fetchQ = makeQuery({ data: { order_status: 'preparing', payment_status: 'paid', payment_method: 'cod', batch_id: null } });
    const updateQ = makeQuery({ data: { id: ORDER_ID, payment_status: 'paid' } });
    const pushOrderQ = makeQuery({ data: { id: ORDER_ID, payment_method: 'cod', total_amount: 500, distance_km: 3.9 } });
    const subsQ = makePushSubsQuery({ data: [WEB_SUB], error: null });
    let ordersCall = 0;
    fromMock.mockImplementation((table: string) => {
      if (table === 'push_subscriptions') return subsQ as never;
      const idx = ordersCall++;
      if (idx === 0) return fetchQ as never;
      if (idx === 1) return updateQ as never;
      return pushOrderQ as never;
    });

    const res = await updateOrderStatus(ORDER_ID, 'ready');
    expect(res.success).toBe(true);
    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(sendNotification).not.toHaveBeenCalled();

    await afterCallbacks[0]();
    expect(sendNotification).toHaveBeenCalledTimes(1);
  });

  it('does not notify for delivered transitions', async () => {
    const fetchQ = makeQuery({ data: { order_status: 'out_for_delivery', payment_status: 'paid', payment_method: 'cod', batch_id: null } });
    const updateQ = makeQuery({ data: { id: ORDER_ID, payment_status: 'paid' } });
    let call = 0;
    fromMock.mockImplementation(() => (call++ === 0 ? fetchQ : updateQ) as never);

    const res = await updateOrderStatus(ORDER_ID, 'delivered');
    expect(res.success).toBe(true);
    expect(afterMock).not.toHaveBeenCalled();
    expect(sendNotification).not.toHaveBeenCalled();
  });
});

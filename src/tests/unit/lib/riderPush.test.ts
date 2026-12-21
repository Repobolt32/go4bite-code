import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@/lib/supabaseAdmin', () => ({ supabaseAdmin: { from: vi.fn() } }));
vi.mock('@/lib/logger', () => ({ logger: { log: vi.fn(), warn: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const afterMock = vi.fn();
vi.mock('next/server', () => ({
  after: (...a: unknown[]) => afterMock(...(a as [])),
}));

const sendNotification = vi.fn(async () => undefined);
vi.mock('web-push', () => ({
  default: { sendNotification: (...a: unknown[]) => sendNotification(...(a as [])) },
}));

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { logger } from '@/lib/logger';
import { notifyRidersOfOrder, scheduleRiderOrderPush } from '@/lib/riderPush';
import type { PushSubscriptionRow } from '@/types/push';

const fromMock = vi.mocked(supabaseAdmin.from);

function q(result: { data?: unknown; error?: unknown }) {
  const chain = {
    select: vi.fn(() => chain),
    eq: vi.fn(() => chain),
    update: vi.fn(() => chain),
    delete: vi.fn(() => chain),
    maybeSingle: vi.fn(async () => result),
  };
  return chain;
}

const NATIVE_SUB: PushSubscriptionRow = {
  id: 'aaaa1111-0000-4000-8000-000000000001',
  rider_id: '715b7303-df37-4d14-a005-fbc5131ddd76',
  platform: 'native',
  token: 'fcm-token-abc',
  p256dh: null,
  auth: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  last_error_at: null,
  error_count: 0,
};

const WEB_SUB: PushSubscriptionRow = {
  id: 'aaaa1111-0000-4000-8000-000000000002',
  rider_id: '715b7303-df37-4d14-a005-fbc5131ddd76',
  platform: 'web',
  token: 'https://fcm.googleapis.com/fcm/send/web-endpoint-1',
  p256dh: 'p256dh-key',
  auth: 'auth-key',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  last_error_at: null,
  error_count: 0,
};

beforeEach(() => {
  process.env.FCM_PROJECT_ID = 'proj-1';
  process.env.FCM_CLIENT_EMAIL = 'push@proj-1.iam.gserviceaccount.com';
  process.env.FCM_PRIVATE_KEY = '-----BEGIN PRIVATE KEY-----\nX\n-----END PRIVATE KEY-----';
  process.env.NEXT_PUBLIC_VAPID_PUBLIC_KEY = 'B-public';
  process.env.VAPID_PRIVATE_KEY = 'priv';
  fromMock.mockReset();
  afterMock.mockReset();
  vi.mocked(logger.log).mockClear();
  vi.mocked(logger.warn).mockClear();
  vi.mocked(logger.error).mockClear();
  sendNotification.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('notifyRidersOfOrder', () => {
  it('fans an order out to native and web subscriptions', async () => {
    const orderQ = q({ data: { id: 'o1', payment_method: 'cod', total_amount: 685, distance_km: 3.95 } });
    const subsQ = { select: vi.fn(async () => ({ data: [NATIVE_SUB, WEB_SUB], error: null })) };
    fromMock.mockImplementation((table: string) => (table === 'orders' ? orderQ : subsQ));

    const fcmRes = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fcmRes);

    await notifyRidersOfOrder('o1');

    expect(fcmRes).toHaveBeenCalledTimes(1);
    const [url, init] = fcmRes.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('https://fcm.googleapis.com/v1/projects/proj-1/messages:send');
    expect(String(init?.body)).toContain('"token":"fcm-token-abc"');
    expect(sendNotification).toHaveBeenCalledTimes(1);
    const [sub] = sendNotification.mock.calls[0];
    expect(sub.endpoint).toBe(WEB_SUB.token);
  });

  it('deletes a web subscription after a 410 from the push service', async () => {
    const orderQ = q({ data: { id: 'o1', payment_method: 'cod', total_amount: 685, distance_km: 3.95 } });
    const subsQ = { select: vi.fn(async () => ({ data: [WEB_SUB], error: null })) };
    const deadQ = {
      delete: vi.fn(() => deadQ),
      eq: vi.fn(async () => ({ error: null })),
    };
    fromMock.mockImplementation((table: string) => {
      if (table === 'orders') return orderQ;
      if (table === 'push_subscriptions') return { select: subsQ.select, delete: deadQ.delete } as never;
      return q({});
    });
    sendNotification.mockImplementationOnce(async () => {
      throw Object.assign(new Error('gone'), { statusCode: 410 });
    });

    await notifyRidersOfOrder('o1');

    expect(deadQ.delete).toHaveBeenCalled();
  });

  it('stamps last_error_at on a transient failure instead of throwing', async () => {
    const orderQ = q({ data: { id: 'o1', payment_method: 'cod', total_amount: 685, distance_km: 3.95 } });
    const errQ = q({ data: { error_count: 0 } });
    const subsQ = {
      select: vi.fn((cols?: string) => {
        if (cols === 'error_count') return errQ;
        return Promise.resolve({ data: [WEB_SUB], error: null });
      }),
      update: vi.fn(() => errQ),
      eq: errQ.eq,
    };
    fromMock.mockImplementation((table: string) => {
      if (table === 'orders') return orderQ;
      if (table === 'push_subscriptions') return subsQ as never;
      return q({});
    });
    sendNotification.mockImplementationOnce(async () => {
      throw Object.assign(new Error('boom'), { statusCode: 503 });
    });

    await expect(notifyRidersOfOrder('o1')).resolves.toBeUndefined();
    expect(subsQ.update).toHaveBeenCalled();
  });

  it('is silent when there are no subscriptions and when the order is missing', async () => {
    fromMock.mockImplementation(() => q({ data: null }));
    await expect(notifyRidersOfOrder('missing')).resolves.toBeUndefined();

    const orderQ = q({ data: null });
    const subsQ = { select: vi.fn(async () => ({ data: [], error: null })) };
    fromMock.mockImplementation((table: string) => (table === 'orders' ? orderQ : subsQ));
    await expect(notifyRidersOfOrder('o1')).resolves.toBeUndefined();
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it('never throws when the push fetch rejects', async () => {
    const orderQ = q({ data: { id: 'o1', payment_method: 'cod', total_amount: 685, distance_km: 3.95 } });
    const subsQ = { select: vi.fn(async () => ({ data: [NATIVE_SUB], error: null })) };
    const errQ = q({ data: { error_count: 0 } });
    const updateQ = { update: vi.fn(() => errQ), eq: vi.fn(async () => ({ error: null })) };
    fromMock.mockImplementation((table: string) => {
      if (table === 'orders') return orderQ;
      if (table === 'push_subscriptions') return { select: subsQ.select, update: updateQ.update, eq: errQ.eq } as never;
      return q({});
    });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network down'); }));

    await expect(notifyRidersOfOrder('o1')).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('scheduleRiderOrderPush', () => {
  it('registers the notify callback via after() when available', async () => {
    const callbacks: Array<() => Promise<void> | void> = [];
    afterMock.mockImplementation((cb: () => Promise<void> | void) => {
      callbacks.push(cb);
    });
    const notifyMock = vi.fn(async () => undefined);

    scheduleRiderOrderPush('o1', notifyMock);

    expect(afterMock).toHaveBeenCalledTimes(1);
    expect(notifyMock).not.toHaveBeenCalled();

    await callbacks[0]();
    expect(notifyMock).toHaveBeenCalledTimes(1);
    expect(notifyMock).toHaveBeenCalledWith('o1');
  });

  it('falls back safely without throwing when after() throws outside request scope', async () => {
    afterMock.mockImplementation(() => {
      throw new Error('after was called outside a request scope');
    });
    const notifyMock = vi.fn(async () => undefined);

    expect(() => scheduleRiderOrderPush('o2', notifyMock)).not.toThrow();
    await vi.waitFor(() => expect(notifyMock).toHaveBeenCalledWith('o2'));
  });

  it('swallows and logs errors when the scheduled notify call rejects', async () => {
    const callbacks: Array<() => Promise<void> | void> = [];
    afterMock.mockImplementation((cb: () => Promise<void> | void) => {
      callbacks.push(cb);
    });
    const notifyMock = vi.fn(async () => {
      throw new Error('push failed');
    });

    scheduleRiderOrderPush('o3', notifyMock);
    await expect(callbacks[0]()).resolves.toBeUndefined();
    expect(logger.error).toHaveBeenCalled();
  });
});

describe('riderPush payload & timing instrumentation', () => {
  it('preserves native notification + data + high priority + channel + tag payload', async () => {
    const orderQ = q({ data: { id: 'o1', payment_method: 'cod', total_amount: 685, distance_km: 3.95 } });
    const subsQ = { select: vi.fn(async () => ({ data: [NATIVE_SUB], error: null })) };
    fromMock.mockImplementation((table: string) => (table === 'orders' ? orderQ : subsQ));

    const fcmRes = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fcmRes);

    await notifyRidersOfOrder('o1');

    const [, init] = fcmRes.mock.calls[0] as [string, RequestInit];
    const body = JSON.parse(String(init.body));
    expect(body).toEqual({
      message: {
        token: 'fcm-token-abc',
        notification: {
          title: 'New order available',
          body: 'New delivery nearby — 4.0 km, cash on delivery',
        },
        data: {
          orderId: 'o1',
          route: '/rider/dashboard',
        },
        android: {
          priority: 'high',
          notification: {
            channel_id: 'default',
            tag: 'order-o1',
          },
        },
      },
    });
  });

  it('logs structured timing for subscription load, OAuth token, and provider responses without leaking secrets', async () => {
    const orderQ = q({ data: { id: 'o1', payment_method: 'cod', total_amount: 685, distance_km: 3.95 } });
    const subsQ = { select: vi.fn(async () => ({ data: [NATIVE_SUB, WEB_SUB], error: null })) };
    fromMock.mockImplementation((table: string) => (table === 'orders' ? orderQ : subsQ));

    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, status: 200 })));
    sendNotification.mockResolvedValueOnce({ statusCode: 201 } as unknown as never);

    await notifyRidersOfOrder('o1');

    const logCalls = vi.mocked(logger.log).mock.calls;
    const serialized = JSON.stringify(logCalls);
    expect(serialized).not.toContain(NATIVE_SUB.token);
    expect(serialized).not.toContain(WEB_SUB.token);
    expect(serialized).not.toContain('priv');
    expect(serialized).not.toContain('BEGIN PRIVATE KEY');
    expect(serialized).not.toContain('mock-access-token');

    const fanoutLog = logCalls.find(([msg]) => String(msg).includes('fanout'));
    expect(fanoutLog?.[1]).toEqual(
      expect.objectContaining({
        orderId: 'o1',
        subsLoadMs: expect.any(Number),
        subscriptionCount: 2,
      }),
    );

    const oauthLog = logCalls.find(([msg]) => String(msg).includes('oauth'));
    expect(oauthLog?.[1]).toEqual(
      expect.objectContaining({
        durationMs: expect.any(Number),
      }),
    );

    const providerLogs = logCalls.filter(([msg]) => String(msg).includes('provider response'));
    expect(providerLogs).toHaveLength(2);
    expect(providerLogs.map(([, meta]) => meta)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ platform: 'native', status: 200, durationMs: expect.any(Number) }),
        expect.objectContaining({ platform: 'web', status: 201, durationMs: expect.any(Number) }),
      ]),
    );
  });

  it('selects rider_earning and includes stored total in native and web push body without breakdown labels', async () => {
    const orderQ = q({
      data: {
        id: 'o-paid',
        payment_method: 'online',
        total_amount: 420,
        distance_km: 4.0,
        rider_earning: 56,
      },
    });
    const subsQ = { select: vi.fn(async () => ({ data: [NATIVE_SUB, WEB_SUB], error: null })) };
    fromMock.mockImplementation((table: string) => (table === 'orders' ? orderQ : subsQ));

    const fcmRes = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fcmRes);

    await notifyRidersOfOrder('o-paid');

    expect(orderQ.select).toHaveBeenCalledWith(expect.stringContaining('rider_earning'));

    const [, fcmInit] = fcmRes.mock.calls[0] as [string, RequestInit];
    const fcmBody = JSON.parse(String(fcmInit.body));
    expect(fcmBody.message.notification.body).toBe('New delivery nearby — 4.0 km · ₹56');
    expect(fcmBody.message.notification.body).not.toMatch(/base|return|peak|bonus|window|rate/i);

    const [, webPayloadRaw] = sendNotification.mock.calls[0] as unknown as [unknown, string];
    const webPayload = JSON.parse(webPayloadRaw);
    expect(webPayload.body).toBe('New delivery nearby — 4.0 km · ₹56');
  });

  it('includes stored total alongside cod or missing distance, and omits it when rider_earning is null', async () => {
    const fcmRes = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fcmRes);

    // COD + distance + stored rider_earning
    const codOrderQ = q({
      data: { id: 'o-cod', payment_method: 'cod', total_amount: 300, distance_km: 3.95, rider_earning: 72 },
    });
    fromMock.mockImplementation((table: string) => (table === 'orders' ? codOrderQ : { select: vi.fn(async () => ({ data: [NATIVE_SUB], error: null })) }));
    await notifyRidersOfOrder('o-cod');
    expect(JSON.parse(String((fcmRes.mock.calls[0] as [string, RequestInit])[1].body)).message.notification.body)
      .toBe('New delivery nearby — 4.0 km, cash on delivery · ₹72');

    // Missing distance + stored rider_earning
    fcmRes.mockClear();
    const noDistOrderQ = q({
      data: { id: 'o-nodist', payment_method: 'online', total_amount: 300, distance_km: null, rider_earning: 56 },
    });
    fromMock.mockImplementation((table: string) => (table === 'orders' ? noDistOrderQ : { select: vi.fn(async () => ({ data: [NATIVE_SUB], error: null })) }));
    await notifyRidersOfOrder('o-nodist');
    expect(JSON.parse(String((fcmRes.mock.calls[0] as [string, RequestInit])[1].body)).message.notification.body)
      .toBe('New delivery nearby · ₹56');

    // Explicit null rider_earning omits total
    fcmRes.mockClear();
    const nullEarningQ = q({
      data: { id: 'o-null', payment_method: 'online', total_amount: 300, distance_km: 4.0, rider_earning: null },
    });
    fromMock.mockImplementation((table: string) => (table === 'orders' ? nullEarningQ : { select: vi.fn(async () => ({ data: [NATIVE_SUB], error: null })) }));
    await notifyRidersOfOrder('o-null');
    expect(JSON.parse(String((fcmRes.mock.calls[0] as [string, RequestInit])[1].body)).message.notification.body)
      .toBe('New delivery nearby — 4.0 km');
  });
});

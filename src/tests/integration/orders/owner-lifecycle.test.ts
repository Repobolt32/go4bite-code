import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
}));

import { acceptOrder, markFoodReady } from '@/app/actions/ownerActions';
import { mintAdminToken } from '../support/auth';
import { integrationRequest } from '../support/requestContext';
import {
  deleteCustomerByPhones,
  deleteOrder,
  getOrder,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-OWNER-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const phones: string[] = [];

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function newOrder(overrides: Partial<SeedOrderInput> = {}) {
  const phone = uniquePhone('90');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'confirmed',
    createdAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
    distanceKm: 3,
    durationSeconds: 900,
    lat: 24.81,
    lng: 85.01,
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

describe('owner order lifecycle (acceptOrder -> markFoodReady)', () => {
  beforeAll(async () => {
    process.env.NEXT_PUBLIC_ENABLE_COD = 'true';
  });

  afterEach(async () => {
    integrationRequest.reset();
    for (const id of createdOrderIds.splice(0)) {
      await deleteOrder(id);
    }
    for (const phone of phones.splice(0)) {
      await deleteCustomerByPhones([phone]);
    }
  });

  afterAll(async () => {
    for (const id of createdOrderIds) await deleteOrder(id);
  });

  it('rejects unauthenticated and non-confirmed transitions without changing the order', async () => {
    const orderId = await newOrder();

    integrationRequest.reset();
    const unauth = await acceptOrder(orderId);
    expect(unauth.success).toBe(false);
    if (!unauth.success) expect(unauth.error).toBe('Unauthorized');
    expect((await getOrder(orderId)).order_status).toBe('confirmed');

    await signInAdmin();
    const notFound = await acceptOrder('00000000-0000-4000-8000-000000000000');
    expect(notFound.success).toBe(false);
    if (!notFound.success) expect(notFound.error).toBe('Order not found');

    await supabaseAdmin.from('orders').update({ order_status: 'preparing' }).eq('id', orderId);
    const wrongStatus = await acceptOrder(orderId);
    expect(wrongStatus.success).toBe(false);
    if (!wrongStatus.success) expect(wrongStatus.error).toBe('Can only accept confirmed orders');
    expect((await getOrder(orderId)).order_status).toBe('preparing');
  });

  it('refuses to accept a confirmed order still inside the free-cancel window', async () => {
    const orderId = await newOrder({ createdAt: new Date().toISOString() });
    await signInAdmin();

    const result = await acceptOrder(orderId);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.code).toBe('ORDER_NOT_RELEASED');
      expect(result.error).toMatch(/free-cancel window/i);
    }

    const order = await getOrder(orderId);
    expect(order.order_status).toBe('confirmed');
    expect(order.accepted_at).toBeNull();
    expect(order.prep_deadline).toBeNull();
  });

  it('accepts a released confirmed order, mints the pickup code, then marks food ready', async () => {
    const orderId = await newOrder();
    await signInAdmin();

    const accepted = await acceptOrder(orderId);
    expect(accepted.success, accepted.success ? '' : accepted.error).toBe(true);
    if (!accepted.success) return;
    expect(accepted.data.order_status).toBe('preparing');
    expect(accepted.data.accepted_at).toBeTruthy();
    expect(accepted.data.prep_deadline).toBeTruthy();

    const afterAccept = await getOrder(orderId);
    expect(afterAccept.order_status).toBe('preparing');
    expect(afterAccept.accepted_at).toBeTruthy();
    expect(afterAccept.prep_deadline).toBeTruthy();

    const { data: pickupCodes, error: pickupError } = await supabaseAdmin
      .from('order_pickup_codes')
      .select('order_id, restaurant_id, code_hash, code_enc')
      .eq('order_id', orderId);
    expect(pickupError).toBeNull();
    expect(pickupCodes).toHaveLength(1);
    expect((pickupCodes?.[0] as { restaurant_id?: string }).restaurant_id).toBeTruthy();
    expect((pickupCodes?.[0] as { code_hash?: string }).code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect((pickupCodes?.[0] as { code_enc?: string }).code_enc).toBeTruthy();

    const secondAccept = await acceptOrder(orderId);
    expect(secondAccept.success).toBe(false);
    if (!secondAccept.success) expect(secondAccept.error).toBe('Can only accept confirmed orders');

    const ready = await markFoodReady(orderId);
    expect(ready.success, ready.success ? '' : ready.error).toBe(true);
    if (!ready.success) return;
    expect(ready.data.order_status).toBe('ready');
    expect(ready.data.food_ready_at).toBeTruthy();

    const afterReady = await getOrder(orderId);
    expect(afterReady.order_status).toBe('ready');
    expect(afterReady.food_ready_at).toBeTruthy();

    const secondReady = await markFoodReady(orderId);
    expect(secondReady.success).toBe(false);
    if (!secondReady.success) expect(secondReady.error).toBe('Can only mark preparing orders as ready');
  });

  it('rejects markFoodReady for non-preparing statuses and unauthenticated callers', async () => {
    const orderId = await newOrder();
    integrationRequest.reset();
    const unauth = await markFoodReady(orderId);
    expect(unauth.success).toBe(false);
    if (!unauth.success) expect(unauth.error).toBe('Unauthorized');

    await signInAdmin();
    const confirmed = await markFoodReady(orderId);
    expect(confirmed.success).toBe(false);
    if (!confirmed.success) expect(confirmed.error).toBe('Can only mark preparing orders as ready');
    expect((await getOrder(orderId)).order_status).toBe('confirmed');

    await supabaseAdmin.from('orders').update({ order_status: 'ready' }).eq('id', orderId);
    const alreadyReady = await markFoodReady(orderId);
    expect(alreadyReady.success).toBe(false);
    expect((await getOrder(orderId)).order_status).toBe('ready');
  });
});

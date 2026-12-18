import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';

vi.mock('@/lib/license', () => ({
  getLicenseState: vi.fn(async () => 'active'),
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: vi.fn(async () => ({
    distanceKm: 3,
    durationSeconds: 900,
    polyline: null,
  })),
  getGoogleMapsTripRouteData: vi.fn(async () => null),
  getGoogleMapsRouteDataForAddress: vi.fn(async () => ({
    distanceKm: 3,
    durationSeconds: 900,
    polyline: null,
  })),
}));

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
}));

import { createOrder, quoteOrder, type OrderInput } from '@/app/actions/orderActions';
import { integrationRequest } from '../support/requestContext';
import {
  acquireStorefrontBaseline,
  expectedDeliveryFee,
  TEST_DELIVERY_PER_KM_ABOVE_2,
} from '../support/baseline';
import {
  countOrdersBy,
  createMenuItem,
  deleteCustomerByPhones,
  deleteMenuItem,
  deleteOrder,
  deleteOrdersByPhones,
  getOrder,
  getOrderItems,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';

const TAG = `IT-CREATE-${uniqueSuffix()}`;
const ITEM_PRICE = 150;
const DISTANCE_KM = 3;
const EXPECTED_FEE = expectedDeliveryFee(DISTANCE_KM);
const EXPECTED_TOTAL = ITEM_PRICE * 2 + EXPECTED_FEE;

let restoreBaseline: () => Promise<void>;
let menuItemId = '';
let ipCounter = 0;
const createdOrderIds: string[] = [];
const phones: string[] = [];

function nextIp(): string {
  ipCounter += 1;
  return `10.7.${(ipCounter % 250) + 1}.${(ipCounter * 7) % 250 + 1}`;
}

function inputFor(overrides: Partial<OrderInput> & { phone: string; itemId: string }): OrderInput {
  return {
    customer_name: `${TAG} Customer`,
    customer_phone: overrides.phone,
    delivery_address: '42 Integration Avenue, Test City',
    items: [
      {
        id: overrides.itemId,
        name: 'Client Spoofed Name',
        price: 1,
        quantity: 2,
      },
    ],
    total_amount: 1,
    payment_method: 'cod',
    lat: 24.81,
    lng: 85.01,
    ...overrides,
  };
}

describe('createOrder / quoteOrder against real DB pricing', () => {
  beforeAll(async () => {
    process.env.NEXT_PUBLIC_ENABLE_COD = 'true';
    restoreBaseline = await acquireStorefrontBaseline();
    const item = await createMenuItem({ name: `${TAG}-DISH`, price: ITEM_PRICE });
    menuItemId = item.id;
  }, 60_000);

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
    await deleteOrdersByPhones(phones);
    if (menuItemId) await deleteMenuItem(menuItemId);
    await restoreBaseline?.();
  }, 60_000);

  it('ignores client-tampered price and total, persists server-priced lines and order state', async () => {
    const phone = uniquePhone('91');
    phones.push(phone);
    const idempotencyKey = `${TAG}-key-${uniqueSuffix()}`;
    const input = inputFor({
      phone,
      itemId: menuItemId,
      idempotency_key: idempotencyKey,
    });
    integrationRequest.setIp(nextIp());

    const result = await createOrder(input);
    expect(result.success, result.error).toBe(true);
    if (!result.success) return;
    const orderId = result.data.id;
    createdOrderIds.push(orderId);

    expect(result.data.total_amount).toBe(EXPECTED_TOTAL);
    expect(EXPECTED_FEE).toBe(DISTANCE_KM * TEST_DELIVERY_PER_KM_ABOVE_2);

    const order = await getOrder(orderId);
    expect(order.total_amount).toBe(EXPECTED_TOTAL);
    expect(order.delivery_fee).toBe(EXPECTED_FEE);
    expect(order.payment_method).toBe('cod');
    expect(order.order_status).toBe('confirmed');
    expect(order.payment_status).toBe('pending');
    expect(order.delivery_code_required).toBe(true);
    expect(order.idempotency_key).toBe(idempotencyKey);

    const items = await getOrderItems(orderId);
    expect(items).toEqual([
      { menu_item_id: menuItemId, price_at_order: ITEM_PRICE, quantity: 2 },
    ]);

    const rawItems = await import('../support/db').then(({ supabaseAdmin }) =>
      supabaseAdmin.from('orders').select('items').eq('id', orderId).single()
    );
    const snapshot = (rawItems.data as { items: Array<{ name: string; price: number; quantity: number }> } | null)
      ?.items;
    expect(snapshot).toEqual([
      { id: menuItemId, name: `${TAG}-DISH`, price: ITEM_PRICE, quantity: 2 },
    ]);

    const cookieStore = (await import('next/headers')).cookies;
    const store = await cookieStore();
    expect(store.get('customer_session')?.value).toBeTruthy();
  });

  it('replays the same idempotency key without creating a second order', async () => {
    const phone = uniquePhone('92');
    phones.push(phone);
    const idempotencyKey = `${TAG}-replay-${uniqueSuffix()}`;
    const input = inputFor({ phone, itemId: menuItemId, idempotency_key: idempotencyKey });

    integrationRequest.setIp(nextIp());
    const first = await createOrder(input);
    expect(first.success, first.error).toBe(true);
    if (!first.success) return;
    createdOrderIds.push(first.data.id);

    integrationRequest.setIp(nextIp());
    const second = await createOrder({
      ...input,
      total_amount: 99999,
      items: [{ ...input.items[0], price: 99999, quantity: 5 }],
    });
    expect(second.success, second.error).toBe(true);
    if (!second.success) return;

    expect(second.data.id).toBe(first.data.id);
    expect(second.data.total_amount).toBe(EXPECTED_TOTAL);
    expect(await countOrdersBy({ idempotency_key: idempotencyKey })).toBe(1);
  });

  it('quoteOrder matches createOrder pricing without writing an order', async () => {
    const phone = uniquePhone('93');
    phones.push(phone);
    const input = inputFor({ phone, itemId: menuItemId });
    integrationRequest.setIp(nextIp());

    const quote = await quoteOrder(input);
    expect(quote.success, quote.success ? '' : quote.error).toBe(true);
    if (!quote.success) return;
    expect(quote.data.total_amount).toBe(EXPECTED_TOTAL);
    expect(quote.data.delivery_fee).toBe(EXPECTED_FEE);
    expect(quote.data.distance_km).toBe(DISTANCE_KM);
    expect(quote.data.discount_amount).toBe(0);
    expect(await countOrdersBy({ customer_phone: phone })).toBe(0);

    integrationRequest.setIp(nextIp());
    const created = await createOrder(input);
    expect(created.success, created.error).toBe(true);
    if (!created.success) return;
    createdOrderIds.push(created.data.id);
    expect(created.data.total_amount).toBe(quote.data.total_amount);
  });

  it('rejects an unknown menu item and writes no order', async () => {
    const phone = uniquePhone('94');
    phones.push(phone);
    integrationRequest.setIp(nextIp());

    const result = await createOrder(inputFor({ phone, itemId: randomUUID() }));
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.error).toMatch(/Invalid menu items/i);
    expect(await countOrdersBy({ customer_phone: phone })).toBe(0);
  });
});

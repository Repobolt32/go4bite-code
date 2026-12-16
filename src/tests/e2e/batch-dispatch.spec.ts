import type { Page } from '@playwright/test';
import {
  createRider,
  getOrder,
  seedOrder,
  supabase,
  uniquePhone,
  uniqueSuffix,
  type E2ERider,
} from './support/db';
import { signCustomerSession } from './support/auth';
import { e2eEnv } from './support/env';
import {
  expect,
  newAdminContext,
  newRiderContext,
  newRoleContext,
  test,
} from './support/fixtures';

/**
 * Batch delivery journeys through the real owner and rider UIs:
 * - one-tap combine of a rider-held stop + an unassigned ready stop, dispatch
 *   of both stops together, grouped rider trip and two-stop delivery credit;
 * - customer cancellation of one stop before dispatch dissolves the batch so
 *   the surviving stop remains dispatchable as a solo order.
 *
 * Stops sit ~44 m apart and within 0.2 km of the rider's fixed browser
 * geolocation so both delivery proofs pass without a GPS hop.
 */
const DURATION_SECONDS = 600;
const STOP_OFFSET = 0.01;
const STOP_GAP = 0.0004;

interface BatchPair {
  rider: E2ERider;
  orderAId: string;
  orderBId: string;
  customerNameA: string;
  customerNameB: string;
  phoneA: string;
  phoneB: string;
  latA: number;
  lngA: number;
}

async function seedBatchPair(
  resources: { orderIds: string[]; customerPhones: string[]; riderIds: string[] },
  suffix: string
): Promise<BatchPair> {
  const customerNameA = `E2E Batch A ${suffix}`;
  const customerNameB = `E2E Batch B ${suffix}`;
  const phoneA = uniquePhone('91');
  const phoneB = uniquePhone('91');
  resources.customerPhones.push(phoneA, phoneB);

  const rider = await createRider({
    name: `E2E Batch Rider ${suffix}`,
    phone: uniquePhone('90'),
    isOnline: true,
  });
  resources.riderIds.push(rider.id);

  const latA = e2eEnv.restoLat + STOP_OFFSET;
  const lngA = e2eEnv.restoLng;
  const latB = latA + STOP_GAP;

  // A is nearer the restaurant (so it becomes stop 1) and is rider-held;
  // B is the unassigned ready candidate the recommendation chip offers.
  const orderAId = await seedOrder({
    customerName: customerNameA,
    phone: phoneA,
    orderStatus: 'ready',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    riderId: rider.id,
    riderEarning: 40,
    lat: latA,
    lng: lngA,
    distanceKm: 3,
    durationSeconds: DURATION_SECONDS,
  });
  const orderBId = await seedOrder({
    customerName: customerNameB,
    phone: phoneB,
    orderStatus: 'ready',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    riderId: null,
    riderEarning: 40,
    lat: latB,
    lng: lngA,
    distanceKm: 3,
    durationSeconds: DURATION_SECONDS,
  });
  resources.orderIds.push(orderAId, orderBId);

  return {
    rider,
    orderAId,
    orderBId,
    customerNameA,
    customerNameB,
    phoneA,
    phoneB,
    latA,
    lngA,
  };
}

async function openOwnerOrders(page: Page, customerName: string): Promise<void> {
  await page.goto(`/admin/orders?q=${encodeURIComponent(customerName)}`);
  await expect(page.getByText('Owner Dashboard')).toBeVisible();
}

async function combineThroughOwner(
  ownerPage: Page,
  pair: BatchPair
): Promise<void> {
  const cardB = ownerPage.locator('.glass-card', { hasText: pair.customerNameB }).first();
  await expect(cardB.getByText(/RECOMMEND: Batch onto/)).toBeVisible({ timeout: 45_000 });
  const combineButton = cardB.getByRole('button', { name: /Combine with/ });
  await expect(combineButton).toContainText(pair.rider.name);
  await expect(cardB.getByText('1 rider · 1 trip · 2 stops')).toBeVisible();
  await combineButton.click();

  await expect
    .poll(
      async () => {
        const failureTexts = await ownerPage
          .locator('[role="status"]')
          .filter({ hasText: /Failed to combine/i })
          .allInnerTexts();
        if (failureTexts.length > 0) throw new Error(failureTexts.join(' | '));
        const [a, b] = await Promise.all([
          getOrder(pair.orderAId),
          getOrder(pair.orderBId),
        ]);
        return [a, b].filter((order) => order.batch_id !== null).length;
      },
      { timeout: 45_000 }
    )
    .toBe(2);
}

test.describe('Batch dispatch and dissolution @smoke', () => {
  test('combine dispatches both stops and the rider delivers them as one credited trip', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(180_000);
    const suffix = uniqueSuffix();
    const pair = await seedBatchPair(resources, suffix);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const riderContext = await newRiderContext(browser, pair.rider, {
      geolocation: { latitude: pair.latA, longitude: pair.lngA },
    });
    const riderPage = await riderContext.newPage();
    try {
      await openOwnerOrders(ownerPage, pair.customerNameB);
      await combineThroughOwner(ownerPage, pair);

      const [combinedA, combinedB] = await Promise.all([
        getOrder(pair.orderAId),
        getOrder(pair.orderBId),
      ]);
      expect(combinedA.batch_id).toBeTruthy();
      expect(combinedB.batch_id).toBe(combinedA.batch_id);
      expect(combinedA.batch_index).toBe(1);
      expect(combinedB.batch_index).toBe(2);
      expect(combinedB.rider_id).toBe(pair.rider.id);
      expect(Number(combinedA.rider_earning)).toBeGreaterThan(0);
      expect(Number(combinedB.rider_earning)).toBeGreaterThan(0);
      const expectedTripEarnings =
        Number(combinedA.rider_earning) + Number(combinedB.rider_earning);

      const { data: batchRow, error: batchError } = await supabase
        .from('batches')
        .select('id, rider_id')
        .eq('id', combinedA.batch_id!)
        .single();
      if (batchError || !batchRow) {
        throw new Error(`[e2e] Failed to read batch row: ${batchError?.message ?? 'no row'}`);
      }
      expect(batchRow.rider_id).toBe(pair.rider.id);

      const combinedCard = ownerPage
        .locator('.glass-card', { hasText: pair.customerNameB })
        .first();
      await expect(combinedCard.getByText(/Combined with/)).toBeVisible();
      await expect(combinedCard.getByText(/Stop 2 of 2 — tap Dispatch/)).toBeVisible();

      // Manual dispatch on the combined stop moves both stops out together.
      await combinedCard.getByRole('button', { name: /Manual dispatch/i }).click();
      await expect
        .poll(
          async () => {
            const [a, b] = await Promise.all([
              getOrder(pair.orderAId),
              getOrder(pair.orderBId),
            ]);
            return [a, b].filter((order) => order.order_status === 'out_for_delivery').length;
          },
          { timeout: 30_000 }
        )
        .toBe(2);

      const [dispatchedA, dispatchedB] = await Promise.all([
        getOrder(pair.orderAId),
        getOrder(pair.orderBId),
      ]);
      for (const order of [dispatchedA, dispatchedB]) {
        expect(order.pickup_otp_verified_at).toBeTruthy();
        expect(order.manual_dispatch).toBe(true);
      }

      // Rider sees one grouped trip card with stop 2 gated behind stop 1.
      await riderPage.goto('/rider/dashboard');
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();
      await expect(riderPage.getByText('Batch Trip · 2 stops')).toBeVisible({
        timeout: 25_000,
      });
      await expect(riderPage.getByText(/Combined by restaurant/)).toBeVisible();
      const stop1Card = riderPage.locator(
        `[data-testid="rider-stop-${dispatchedA.id}"]`
      );
      const stop2Card = riderPage.locator(
        `[data-testid="rider-stop-${dispatchedB.id}"]`
      );
      await expect(stop1Card).toBeVisible();
      await expect(stop2Card).toBeVisible();
      await expect(
        stop2Card.getByRole('button', { name: 'Delivered', exact: true })
      ).toBeDisabled();

      // Deliver stop 1.
      await stop1Card.getByRole('button', { name: 'Delivered', exact: true }).click();
      const stop1Dialog = riderPage.getByRole('dialog');
      await expect(stop1Dialog).toBeVisible();
      await stop1Dialog.getByRole('button', { name: /Yes, Delivered/i }).click();
      await expect
        .poll(async () => (await getOrder(pair.orderAId)).order_status, { timeout: 30_000 })
        .toBe('delivered');
      expect((await getOrder(pair.orderBId)).order_status).toBe('out_for_delivery');

      // Deliver stop 2 from the refreshed dashboard.
      await riderPage.reload();
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();
      await expect(riderPage.getByText(pair.customerNameB).first()).toBeVisible({
        timeout: 25_000,
      });
      await riderPage.getByRole('button', { name: 'Delivered', exact: true }).click();
      const stop2Dialog = riderPage.getByRole('dialog');
      await expect(stop2Dialog).toBeVisible();
      await stop2Dialog.getByRole('button', { name: /Yes, Delivered/i }).click();
      await expect
        .poll(async () => (await getOrder(pair.orderBId)).order_status, { timeout: 30_000 })
        .toBe('delivered');

      const [deliveredA, deliveredB] = await Promise.all([
        getOrder(pair.orderAId),
        getOrder(pair.orderBId),
      ]);
      for (const order of [deliveredA, deliveredB]) {
        expect(order.delivered_at).toBeTruthy();
        expect(order.payment_status).toBe('paid');
      }
      expect(Number(deliveredA.rider_earning)).toBeCloseTo(
        Number(combinedA.rider_earning),
        2
      );
      expect(Number(deliveredB.rider_earning)).toBeCloseTo(
        Number(combinedB.rider_earning),
        2
      );

      // Settlement invariant: each stop is credited once, totalling both
      // stored stop earnings.
      const { data: riderRow, error: riderError } = await supabase
        .from('riders')
        .select('total_deliveries, total_earnings')
        .eq('id', pair.rider.id)
        .single();
      if (riderError || !riderRow) {
        throw new Error(`[e2e] Failed to read rider totals: ${riderError?.message ?? 'no row'}`);
      }
      expect(riderRow.total_deliveries).toBe(2);
      expect(Number(riderRow.total_earnings)).toBeCloseTo(expectedTripEarnings, 2);
    } finally {
      await ownerContext.close();
      await riderContext.close();
    }
  });

  test('customer cancelling stop 2 dissolves the batch and the survivor dispatches solo', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(180_000);
    const suffix = uniqueSuffix();
    const pair = await seedBatchPair(resources, suffix);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const customerContext = await newRoleContext(browser, { baseURL: e2eEnv.baseURL });
    const customerPage = await customerContext.newPage();
    const riderContext = await newRiderContext(browser, pair.rider, {
      geolocation: { latitude: pair.latA, longitude: pair.lngA },
    });
    const riderPage = await riderContext.newPage();
    try {
      await openOwnerOrders(ownerPage, pair.customerNameB);
      await combineThroughOwner(ownerPage, pair);

      const combinedB = await getOrder(pair.orderBId);
      expect(combinedB.batch_id).toBeTruthy();
      const batchId = combinedB.batch_id!;

      // Customer cancels stop 2 through the tracker.
      await customerContext.addCookies([
        {
          name: 'customer_session',
          value: await signCustomerSession(pair.phoneB, [pair.orderBId]),
          url: e2eEnv.baseURL,
          httpOnly: true,
          sameSite: 'Lax',
        },
      ]);
      await customerPage.goto(`/track/order/${pair.orderBId}`);
      await expect(
        customerPage.locator('[data-testid="order-status-heading"]')
      ).toBeVisible();
      await customerPage.locator('button:visible', { hasText: /^Cancel Order$/ }).first().click();
      await customerPage.locator('#cancel-reason-input').fill('E2E batch cancellation');
      await customerPage.getByRole('button', { name: /Yes, Cancel Order/ }).click();
      await expect(
        customerPage.getByRole('heading', { name: 'ORDER CANCELLED' })
      ).toBeVisible({ timeout: 20_000 });
      await expect
        .poll(async () => (await getOrder(pair.orderBId)).order_status, { timeout: 20_000 })
        .toBe('cancelled');

      // Dissolution invariant: both stops released, batch row deleted, the
      // survivor remains ready and rider-held.
      await expect
        .poll(async () => (await getOrder(pair.orderAId)).batch_id, { timeout: 20_000 })
        .toBeNull();
      const [survivor, cancelled] = await Promise.all([
        getOrder(pair.orderAId),
        getOrder(pair.orderBId),
      ]);
      expect(survivor.batch_index).toBeNull();
      expect(survivor.order_status).toBe('ready');
      expect(survivor.rider_id).toBe(pair.rider.id);
      expect(cancelled.batch_id).toBeNull();
      expect(cancelled.batch_index).toBeNull();
      const { count: batchCount, error: batchError } = await supabase
        .from('batches')
        .select('id', { count: 'exact', head: true })
        .eq('id', batchId);
      if (batchError) throw new Error(`[e2e] Failed to count batches: ${batchError.message}`);
      expect(batchCount ?? 0).toBe(0);

      // The owner can still manually dispatch the surviving stop solo.
      await openOwnerOrders(ownerPage, pair.customerNameA);
      const cardA = ownerPage.locator('.glass-card', { hasText: pair.customerNameA }).first();
      await expect(cardA).toBeVisible();
      await cardA.getByRole('button', { name: /Manual dispatch/i }).click();
      await expect
        .poll(async () => (await getOrder(pair.orderAId)).order_status, { timeout: 30_000 })
        .toBe('out_for_delivery');
      await expect(cardA.getByText(/Dispatch failed:/i)).toHaveCount(0);

      // Rider sees the survivor as one normal stop, not a batch trip.
      await riderPage.goto('/rider/dashboard');
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();
      await expect(riderPage.getByText(pair.customerNameA).first()).toBeVisible({
        timeout: 25_000,
      });
      await expect(riderPage.getByText(/Batch Trip/)).toHaveCount(0);
      await expect(riderPage.locator('[data-testid="unbatched-pair-card"]')).toHaveCount(0);
      await expect(riderPage.getByText(pair.customerNameB)).toHaveCount(0);
    } finally {
      await ownerContext.close();
      await customerContext.close();
      await riderContext.close();
    }
  });
});

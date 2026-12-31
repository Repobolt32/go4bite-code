import {
  createRider,
  getOrder,
  seedOrder,
  seedPickupCode,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { e2eEnv } from './support/env';
import { expect, newRiderContext, test, type GeoPoint } from './support/fixtures';

/**
 * Regression test for #160 (parent spec #157):
 * A slow/held dashboard refresh must never block the rider pickup confirm
 * mutation behind a shared Server Action queue.
 */
test.describe('Rider pickup confirm queue latency (#160)', () => {
  test('pickup confirmation completes within 2.5s even while a background dashboard refresh is held for 9s', async ({
    browser,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const customerPhone = uniquePhone('98');
    resources.customerPhones.push(customerPhone);

    const rider = await createRider({
      name: `E2E Queue Rider ${suffix}`,
      phone: uniquePhone('97'),
    });
    resources.riderIds.push(rider.id);

    const deliveryPoint: GeoPoint = {
      latitude: e2eEnv.restoLat + 0.01,
      longitude: e2eEnv.restoLng,
    };

    const orderId = await seedOrder({
      customerName: `E2E Pickup Queue ${suffix}`,
      phone: customerPhone,
      orderStatus: 'ready',
      riderId: rider.id,
      distanceKm: 2,
      deliveryFee: 30,
      totalAmount: 230,
      lat: deliveryPoint.latitude,
      lng: deliveryPoint.longitude,
      withDeliveryCode: true,
    });
    resources.orderIds.push(orderId);

    // Precompute the tracking polyline so the pickup action does not await a
    // billable Google Routes call while this test measures server-action latency.
    const { error: polylineError } = await supabase
      .from('orders')
      .update({ route_polyline: 'e2e-precomputed-route' })
      .eq('id', orderId);
    if (polylineError) {
      throw new Error(`[e2e] Failed to seed route polyline: ${polylineError.message}`);
    }

    const pickupCode = await seedPickupCode(orderId);

    const riderContext = await newRiderContext(browser, rider, {
      geolocation: deliveryPoint,
    });
    const riderPage = await riderContext.newPage();

    let releaseHeldRefresh: () => void = () => {};
    const releasePromise = new Promise<void>((resolve) => {
      releaseHeldRefresh = resolve;
    });

    try {
      let dashboardRequestCount = 0;
      let markHeldInFlight: () => void = () => {};
      const heldInFlight = new Promise<void>((resolve) => {
        markHeldInFlight = resolve;
      });

      await riderPage.route('**/api/rider/dashboard*', async (route) => {
        dashboardRequestCount += 1;
        if (dashboardRequestCount === 2) {
          markHeldInFlight();
          await Promise.race([
            releasePromise,
            new Promise<void>((resolve) => setTimeout(resolve, 9_000)),
          ]);
        }
        await route.continue().catch(() => {});
      });

      await riderPage.goto('/rider/dashboard');
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible({
        timeout: 20_000,
      });

      const pickupEntry = riderPage.locator('[data-testid="pickup-code-entry"]');
      const pickupInput = riderPage.locator(`#pickup-code-${orderId}`);
      await expect(pickupEntry).toBeVisible({ timeout: 20_000 });
      await expect(pickupInput).toBeVisible();

      // Trigger a background refresh (visibility resume) and wait until it is actively held.
      await riderPage.evaluate(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await heldInFlight;

      await pickupInput.fill(pickupCode);
      await riderPage.getByRole('button', { name: /Confirm pickup/i }).click();

      // Must complete and dismiss the pickup entry promptly without waiting 9s.
      await expect(pickupEntry).toBeHidden({ timeout: 2_500 });

      const updatedOrder = await getOrder(orderId);
      expect(updatedOrder.order_status).toBe('out_for_delivery');
      expect(updatedOrder.pickup_otp_verified_at).toBeTruthy();

      const { data: codeRow, error: codeErr } = await supabase
        .from('order_pickup_codes')
        .select('closed_at, closed_reason, closed_by')
        .eq('order_id', orderId)
        .single();
      if (codeErr || !codeRow) {
        throw new Error(`[e2e] Failed to read order_pickup_codes: ${codeErr?.message ?? 'no row'}`);
      }
      expect(codeRow.closed_at).toBeTruthy();
      expect(codeRow.closed_by).toBe('rider');
    } finally {
      releaseHeldRefresh();
      await riderPage.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
      await riderContext.close();
    }
  });
});

import {
  getOrder,
  seedOrder,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { e2eEnv } from './support/env';
import { expect, newAdminContext, test, type GeoPoint } from './support/fixtures';

/**
 * Regression for #157 / #158:
 * Background owner dashboard refresh (`GET /api/admin/dashboard-snapshot`) must not contend on
 * the Next.js Server Action queue with owner mutations such as Manual dispatch.
 * Holding the background refresh in-flight for 9s must still allow Manual
 * dispatch to complete and surface its success toast within 2.5s.
 */
test.describe('Owner dispatch queue latency @smoke', () => {
  test('manual dispatch succeeds within 2.5s while background order refresh is held for 9s', async ({
    browser,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const customerName = `E2E Queue ${suffix}`;
    const phone = uniquePhone('94');
    resources.customerPhones.push(phone);

    const deliveryPoint: GeoPoint = {
      latitude: e2eEnv.restoLat + 0.01,
      longitude: e2eEnv.restoLng,
    };
    const orderId = await seedOrder({
      customerName,
      phone,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: null,
      riderEarning: null,
      lat: deliveryPoint.latitude,
      lng: deliveryPoint.longitude,
      distanceKm: 3,
    });
    resources.orderIds.push(orderId);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();

    let holdTimer: ReturnType<typeof setTimeout> | undefined;
    let releaseHeldRoute!: () => void;
    const teardownRelease = new Promise<void>((resolve) => {
      releaseHeldRoute = resolve;
    });
    let markRefreshInFlight!: () => void;
    const refreshInFlight = new Promise<void>((resolve) => {
      markRefreshInFlight = resolve;
    });
    let heldCount = 0;

    try {
      await ownerPage.route('**/api/admin/dashboard-snapshot*', async (route) => {
        const reqUrl = route.request().url();
        const isOrdersRefresh = !reqUrl.includes('includeOrders=0');
        if (route.request().method() === 'GET' && isOrdersRefresh && heldCount === 0) {
          heldCount += 1;
          markRefreshInFlight();
          await Promise.race([
            new Promise<void>((resolve) => {
              holdTimer = setTimeout(resolve, 9_000);
            }),
            teardownRelease,
          ]);
        }
        await route.continue().catch(() => {});
      });

      await ownerPage.goto(`/admin/orders?q=${encodeURIComponent(customerName)}`);
      const card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible({ timeout: 20_000 });

      // Trigger an immediate background order refresh and confirm it is held in-flight.
      await ownerPage.evaluate(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      await refreshInFlight;
      expect(heldCount).toBe(1);

      // With GET /api/admin/dashboard-snapshot held open, Manual dispatch must not queue behind it.
      await card.getByRole('button', { name: /Manual dispatch/i }).click();
      await expect(
        ownerPage.getByText('Manual dispatch recorded - no rider assigned')
      ).toBeVisible({ timeout: 2_500 });

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 20_000 })
        .toBe('out_for_delivery');

      const dispatched = await getOrder(orderId);
      expect(dispatched.pickup_otp_verified_at).toBeTruthy();
      expect(dispatched.manual_dispatch).toBe(true);
      expect(dispatched.rider_id).toBeNull();

      const { data: pickupCode, error: pickupCodeError } = await supabase
        .from('order_pickup_codes')
        .select('closed_at, closed_reason, closed_by')
        .eq('order_id', orderId)
        .single();
      if (pickupCodeError || !pickupCode) {
        throw new Error(
          `[e2e] Failed to read pickup code row: ${pickupCodeError?.message ?? 'no row'}`
        );
      }
      expect(pickupCode.closed_at).toBeTruthy();
      expect(pickupCode.closed_reason).toBe('dispatched');
      expect(pickupCode.closed_by).toBe('owner');
    } finally {
      if (holdTimer !== undefined) clearTimeout(holdTimer);
      releaseHeldRoute();
      await ownerPage.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
      await ownerContext.close();
    }
  });
});

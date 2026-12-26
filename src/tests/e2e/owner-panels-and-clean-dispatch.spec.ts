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
import { expect, newAdminContext, test, type GeoPoint } from './support/fixtures';

/**
 * Regression for #159 (parent spec #157):
 * Owner advisories (`batch-recommendations`, `lost-batch-alerts`, `pending-returns`),
 * `PickupCodePanel`, and `RiderPanel` must load via same-origin GET endpoints
 * (without background Server Action contention or 5s pickup-code polling), render
 * the pickup code + rider chip, and allow `Manual dispatch` on clean page load
 * within 2.5s.
 */
test.describe('Owner panels and clean dispatch (#159)', () => {
  test('renders pickup code + rider chip via GET endpoints without 5s polling and dispatches within 2.5s', async ({
    browser,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const customerName = `E2E Panel ${suffix}`;
    const customerPhone = uniquePhone('93');
    resources.customerPhones.push(customerPhone);

    const rider = await createRider({
      name: `E2E Panel Rider ${suffix}`,
      phone: uniquePhone('92'),
      isOnline: true,
    });
    resources.riderIds.push(rider.id);

    const deliveryPoint: GeoPoint = {
      latitude: e2eEnv.restoLat + 0.01,
      longitude: e2eEnv.restoLng,
    };
    const orderId = await seedOrder({
      customerName,
      phone: customerPhone,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: rider.id,
      riderEarning: 40,
      lat: deliveryPoint.latitude,
      lng: deliveryPoint.longitude,
      distanceKm: 3,
    });
    resources.orderIds.push(orderId);

    const pickupCode = await seedPickupCode(orderId);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();

    const getEndpointStatuses = new Map<string, number[]>();
    const nextActionPosts: number[] = [];
    let settledAt = 0;

    ownerPage.on('response', (res) => {
      const req = res.request();
      if (req.method() !== 'GET') return;
      const pathname = new URL(res.url()).pathname;
      const list = getEndpointStatuses.get(pathname) ?? [];
      list.push(res.status());
      getEndpointStatuses.set(pathname, list);
    });

    ownerPage.on('request', (req) => {
      if (settledAt === 0) return;
      if (req.method() === 'POST' && req.headers()['next-action']) {
        nextActionPosts.push(Date.now());
      }
    });

    try {
      await ownerPage.goto(`/admin/orders?q=${encodeURIComponent(customerName)}`);

      const card = ownerPage.locator('.glass-card', { hasText: customerName });
      await expect(card).toBeVisible({ timeout: 20_000 });

      const pickupPanel = card.getByTestId('pickup-code-panel');
      await expect(pickupPanel).toBeVisible({ timeout: 20_000 });
      await expect(pickupPanel).toContainText(pickupCode);
      // The assigned rider bar is collapsed by default; expanding shows the
      // rider's name and phone from the GET lookup.
      await card.getByRole('button', { name: /Assigned/i }).click();
      await expect(card.getByText(rider.name, { exact: true })).toBeVisible();
      await expect(card.getByRole('link', { name: rider.phone })).toBeVisible();

      const expectedGetPaths = [
        '/api/admin/dashboard-snapshot',
        `/api/admin/orders/${orderId}/pickup-code`,
        `/api/admin/riders/${rider.id}`,
      ];

      await expect
        .poll(
          () => expectedGetPaths.every((p) => (getEndpointStatuses.get(p) ?? []).includes(200)),
          { timeout: 10_000 },
        )
        .toBe(true);

      const pickupGetsAtLoad = (getEndpointStatuses.get(`/api/admin/orders/${orderId}/pickup-code`) ?? []).length;
      const riderGetsAtLoad = (getEndpointStatuses.get(`/api/admin/riders/${rider.id}`) ?? []).length;
      expect(pickupGetsAtLoad).toBe(1);
      expect(riderGetsAtLoad).toBe(1);

      settledAt = Date.now();

      // Observe for >5.5s (past any 5s interval, before the 15s dashboard poll) to confirm
      // PickupCodePanel does not poll every 5s and no background Server Actions fire.
      await expect
        .poll(() => Date.now() - settledAt, { timeout: 8_000, intervals: [500] })
        .toBeGreaterThanOrEqual(5_500);

      expect(getEndpointStatuses.get(`/api/admin/orders/${orderId}/pickup-code`) ?? []).toHaveLength(1);
      expect(getEndpointStatuses.get(`/api/admin/riders/${rider.id}`) ?? []).toHaveLength(1);
      expect(nextActionPosts).toHaveLength(0);

      // Clean manual dispatch must succeed and show toast within 2.5s.
      await card.getByRole('button', { name: /^Dispatch$/i }).click();
      await expect(
        ownerPage.getByText('Dispatch recorded with the assigned rider'),
      ).toBeVisible({ timeout: 2_500 });

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 20_000 })
        .toBe('out_for_delivery');

      const dispatched = await getOrder(orderId);
      expect(dispatched.pickup_otp_verified_at).toBeTruthy();
      expect(dispatched.manual_dispatch).toBe(true);
      expect(dispatched.rider_id).toBe(rider.id);

      const { data: codeRow, error: codeErr } = await supabase
        .from('order_pickup_codes')
        .select('closed_at, closed_reason, closed_by')
        .eq('order_id', orderId)
        .single();
      if (codeErr || !codeRow) {
        throw new Error(
          `[e2e] Failed to read pickup code row: ${codeErr?.message ?? 'no row'}`,
        );
      }
      expect(codeRow.closed_at).toBeTruthy();
      expect(codeRow.closed_reason).toBe('dispatched');
      expect(codeRow.closed_by).toBe('owner');
    } finally {
      await ownerContext.close();
    }
  });
});

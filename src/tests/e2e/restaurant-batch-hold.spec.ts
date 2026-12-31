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
import { e2eEnv } from './support/env';
import { expect, newAdminContext, newRiderContext, test } from './support/fixtures';

/**
 * Cross-role restaurant batch-hold journeys (Spec #225A, ticket #236):
 * - success: arrived rider gets a preparing-candidate hold offer, accepts,
 *   sees the live countdown and locked pickup, owner marks the candidate ready
 *   strictly before expiry, hold succeeds and per-parcel pickup unlocks;
 * - expiry: arrived rider accepts the same kind of hold, the hold window
 *   elapses (seeded DB timestamp + periodic resolver), the candidate returns
 *   to the pool and the rider is left solo on the original order and payout.
 *
 * Time-sensitive states seed database timestamps instead of waiting minutes.
 */

const HOLD_LOCKED_MESSAGE =
  'Waiting for restaurant — pickup unlocks when both orders are ready or the hold ends.';

async function dbNowIso(): Promise<string> {
  const { data, error } = await supabase.rpc('db_now');
  if (error || typeof data !== 'string') {
    throw new Error(`[e2e] db_now failed: ${error?.message ?? 'non-string result'}`);
  }
  return data;
}

async function updateOrderFields(orderId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabase.from('orders').update(patch).eq('id', orderId);
  if (error) throw new Error(`[e2e] Failed to update order ${orderId}: ${error.message}`);
}

async function refreshRiderLocation(riderId: string, lat: number, lng: number): Promise<void> {
  const { error } = await supabase
    .from('riders')
    .update({
      current_location: { lat, lng },
      location_updated_at: await dbNowIso(),
      is_online: true,
    })
    .eq('id', riderId);
  if (error) throw new Error(`[e2e] Failed to refresh rider location: ${error.message}`);
}

async function readBatchingEnabled(): Promise<boolean | null> {
  const { data, error } = await supabase
    .from('app_settings')
    .select('batching_enabled')
    .eq('id', 'global')
    .maybeSingle();
  if (error) throw new Error(`[e2e] Failed to read batching_enabled: ${error.message}`);
  return (data?.batching_enabled as boolean | null | undefined) ?? null;
}

async function setBatchingEnabled(enabled: boolean): Promise<void> {
  const { error } = await supabase
    .from('app_settings')
    .update({ batching_enabled: enabled })
    .eq('id', 'global');
  if (error) throw new Error(`[e2e] Failed to set batching_enabled: ${error.message}`);
}

interface HoldRow {
  id: string;
  batch_id: string;
  started_at: string;
  expires_at: string;
  outcome: string | null;
  resolved_at: string | null;
}

async function latestHold(
  riderId: string,
  activeId: string,
  candidateId: string,
): Promise<HoldRow | null> {
  const { data, error } = await supabase
    .from('batch_holds')
    .select('id, batch_id, started_at, expires_at, outcome, resolved_at')
    .eq('rider_id', riderId)
    .eq('active_order_id', activeId)
    .eq('candidate_order_id', candidateId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`[e2e] Failed to read batch hold: ${error.message}`);
  return (data as HoldRow | null) ?? null;
}

async function triggerOffersRefresh(page: Page): Promise<void> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && response.url().includes('/rider/dashboard'),
    { timeout: 20_000 },
  );
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await responsePromise;
}

interface HoldFixture {
  rider: E2ERider;
  activeId: string;
  candidateId: string;
  activeCustomerName: string;
  candidateCustomerName: string;
}

async function seedHoldFixture(
  resources: { orderIds: string[]; customerPhones: string[]; riderIds: string[] },
  suffix: string,
): Promise<HoldFixture> {
  const rider = await createRider({
    name: `E2E BH Rider ${suffix}`,
    phone: uniquePhone('97'),
    isOnline: true,
  });
  resources.riderIds.push(rider.id);

  const nowMs = Date.parse(await dbNowIso());
  const pastIso = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString();
  const futureIso = (minutes: number) => new Date(nowMs + minutes * 60_000).toISOString();
  const restoLat = e2eEnv.restoLat;
  const restoLng = e2eEnv.restoLng;

  const activeCustomerName = `E2E BH Active ${suffix}`;
  const candidateCustomerName = `E2E BH Candidate ${suffix}`;
  const activePhone = uniquePhone('97');
  const candidatePhone = uniquePhone('97');
  resources.customerPhones.push(activePhone, candidatePhone);

  const activeId = await seedOrder({
    customerName: activeCustomerName,
    phone: activePhone,
    orderStatus: 'ready',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    riderId: rider.id,
    riderEarning: 52,
    lat: restoLat + 0.004,
    lng: restoLng,
    distanceKm: 1.2,
    durationSeconds: 240,
    createdAt: pastIso(10),
  });
  resources.orderIds.push(activeId);
  await updateOrderFields(activeId, {
    rider_base_pay: 40,
    rider_return_pay: 8,
    rider_peak_pay: 4,
    prep_deadline: futureIso(15),
    eta_minutes: 35,
    accepted_at: pastIso(9),
    rider_accepted_at: pastIso(8),
    food_ready_at: pastIso(1),
  });

  const candidateId = await seedOrder({
    customerName: candidateCustomerName,
    phone: candidatePhone,
    orderStatus: 'preparing',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    riderId: null,
    riderEarning: null,
    lat: restoLat + 0.006,
    lng: restoLng,
    distanceKm: 1.0,
    durationSeconds: 240,
    createdAt: pastIso(5),
  });
  resources.orderIds.push(candidateId);
  await updateOrderFields(candidateId, {
    prep_deadline: futureIso(4.5),
    eta_minutes: 40,
  });

  await refreshRiderLocation(rider.id, restoLat, restoLng);

  return { rider, activeId, candidateId, activeCustomerName, candidateCustomerName };
}

async function acceptHoldFromRider(riderPage: Page, fixture: HoldFixture): Promise<HoldRow> {
  await riderPage.goto('/rider/dashboard');
  await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible({ timeout: 30_000 });
  const arrivalButton = riderPage.getByTestId(`arrived-at-restaurant-btn-${fixture.activeId}`);
  await expect(arrivalButton).toBeVisible({ timeout: 25_000 });
  await refreshRiderLocation(fixture.rider.id, e2eEnv.restoLat, e2eEnv.restoLng);
  await arrivalButton.click();
  await expect(riderPage.getByTestId(`arrived-state-${fixture.activeId}`)).toBeVisible({
    timeout: 20_000,
  });
  await expect
    .poll(async () => (await getOrder(fixture.activeId)).restaurant_arrived_at, { timeout: 15_000 })
    .toBeTruthy();

  let offered = false;
  for (let attempt = 0; attempt < 10; attempt++) {
    await triggerOffersRefresh(riderPage);
    const card = riderPage.locator('[data-testid="second-order-offer"]');
    await expect(card).toBeVisible({ timeout: 35_000 });
    const offeredId = await card.getAttribute('data-order-id');
    if (offeredId === fixture.candidateId) {
      offered = true;
      break;
    }
    await card.locator('[data-testid="second-order-decline-btn"]').click();
    await expect(card).toBeHidden({ timeout: 10_000 });
  }
  expect(offered, 'arrived rider should receive the preparing-candidate hold offer').toBe(true);

  const holdOffer = riderPage.locator(
    `[data-testid="second-order-offer"][data-order-id="${fixture.candidateId}"]`,
  );
  await expect(holdOffer.getByTestId('second-order-hold-label')).toHaveText(
    'Restaurant hold · pick up both orders before delivery',
  );
  await expect(holdOffer.getByTestId('second-order-kitchen-wait')).toHaveText(
    'Up to 5 minutes of kitchen waiting',
  );
  await expect(holdOffer.getByTestId('second-order-ready-by')).toBeVisible();
  await expect(holdOffer.getByTestId('second-order-stop-order')).toBeVisible();

  await holdOffer.locator('[data-testid="second-order-accept-btn"]').click();
  await expect
    .poll(async () => await latestHold(fixture.rider.id, fixture.activeId, fixture.candidateId), {
      timeout: 20_000,
    })
    .not.toBeNull();
  const hold = await latestHold(fixture.rider.id, fixture.activeId, fixture.candidateId);
  if (!hold) throw new Error('[e2e] hold row missing after acceptance');
  return hold;
}

async function cleanupHoldFixtures(ids: string[], riderId: string): Promise<void> {
  if (ids.length > 0) {
    await supabase
      .from('batch_holds')
      .delete()
      .or(`active_order_id.in.(${ids.join(',')}),candidate_order_id.in.(${ids.join(',')})`);
  }
  await supabase.from('batch_hold_offer_alerts').delete().eq('rider_id', riderId);
}

test.describe('Restaurant batch holds', () => {
  test('arrived rider accepts a preparing-parcel hold, owner marks it ready, success unlocks pickup', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(180_000);
    const suffix = uniqueSuffix();
    const originalBatching = await readBatchingEnabled();
    if (originalBatching !== true) await setBatchingEnabled(true);

    const fixture = await seedHoldFixture(resources, suffix);
    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const riderContext = await newRiderContext(browser, fixture.rider);
    const riderPage = await riderContext.newPage();

    try {
      const hold = await acceptHoldFromRider(riderPage, fixture);
      expect(hold.outcome).toBeNull();
      expect(Date.parse(hold.expires_at) - Date.parse(hold.started_at)).toBe(300_000);

      // Live hold UI: both parcels in one batch trip, countdown ticking,
      // pickup entry and pickup-issue reporting locked with an explanation.
      await expect(riderPage.getByTestId('batch-hold-countdown')).toBeVisible({ timeout: 20_000 });
      await expect(riderPage.getByTestId('batch-hold-remaining')).toHaveText(/^\d+:\d{2}$/);
      await expect(riderPage.getByText(HOLD_LOCKED_MESSAGE, { exact: true })).toBeVisible();
      await expect(riderPage.locator('[data-testid="pickup-code-entry"]')).toHaveCount(0);
      await expect(riderPage.getByTestId(`rider-stop-${fixture.activeId}`)).toBeVisible();
      await expect(riderPage.getByTestId(`rider-stop-${fixture.candidateId}`)).toBeVisible();
      await expect(
        riderPage.getByTestId(`report-pickup-issue-${fixture.activeId}`),
      ).toHaveCount(0);

      // Owner sees the pairing hold state on the preparing candidate card.
      await ownerPage.goto(
        `/admin/orders?q=${encodeURIComponent(fixture.candidateCustomerName)}`,
        { timeout: 90_000 },
      );
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible({ timeout: 30_000 });
      const candidateCard = ownerPage
        .locator('.glass-card', { hasText: fixture.candidateCustomerName })
        .first();
      await expect(candidateCard.getByTestId('owner-batch-hold-state')).toBeVisible({
        timeout: 20_000,
      });
      await expect(candidateCard.getByTestId('owner-batch-hold-state')).toContainText(
        'Restaurant hold — pair waiting for both orders ready',
      );

      // Owner marks the candidate ready strictly before expiry through the UI.
      await candidateCard.getByRole('button', { name: /Food Is Ready/i }).click();
      await expect
        .poll(async () => (await getOrder(fixture.candidateId)).order_status, { timeout: 30_000 })
        .toBe('ready');
      await expect
        .poll(async () => (await latestHold(fixture.rider.id, fixture.activeId, fixture.candidateId))?.outcome, {
          timeout: 15_000,
        })
        .toBe('succeeded');
      const succeeded = await latestHold(
        fixture.rider.id,
        fixture.activeId,
        fixture.candidateId,
      );
      expect(succeeded?.resolved_at).toBeTruthy();

      const [activeAfter, candidateAfter] = await Promise.all([
        getOrder(fixture.activeId),
        getOrder(fixture.candidateId),
      ]);
      expect(activeAfter.batch_id).toBeTruthy();
      expect(candidateAfter.batch_id).toBe(activeAfter.batch_id);
      expect(candidateAfter.rider_id).toBe(fixture.rider.id);
      expect(activeAfter.rider_earning).not.toBeNull();
      expect(candidateAfter.rider_earning).not.toBeNull();

      // Reconnect: countdown is gone and per-parcel pickup entry is unlocked.
      await ownerPage.reload();
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();
      await expect(
        ownerPage
          .locator('.glass-card', { hasText: fixture.candidateCustomerName })
          .first()
          .getByTestId('owner-batch-hold-state'),
      ).toHaveCount(0);

      await riderPage.reload();
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect(riderPage.getByTestId('batch-hold-countdown')).toHaveCount(0);
      await expect(riderPage.locator('[data-testid="pickup-code-entry"]')).toHaveCount(2);
      await expect(riderPage.getByTestId(`rider-stop-${fixture.activeId}`)).toBeVisible();
      await expect(riderPage.getByTestId(`rider-stop-${fixture.candidateId}`)).toBeVisible();
      await expect(riderPage.getByText(HOLD_LOCKED_MESSAGE, { exact: true })).toHaveCount(0);
    } finally {
      await ownerContext.close().catch(() => {});
      await riderContext.close().catch(() => {});
      await cleanupHoldFixtures(
        [fixture.activeId, fixture.candidateId],
        fixture.rider.id,
      );
      if (originalBatching !== null) {
        await setBatchingEnabled(originalBatching).catch(() => undefined);
      }
    }
  });

  test('expired hold releases the candidate back to the pool and leaves the rider solo at original pay', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(180_000);
    const suffix = uniqueSuffix();
    const originalBatching = await readBatchingEnabled();
    if (originalBatching !== true) await setBatchingEnabled(true);

    const fixture = await seedHoldFixture(resources, suffix);
    const riderContext = await newRiderContext(browser, fixture.rider);
    const riderPage = await riderContext.newPage();

    try {
      const hold = await acceptHoldFromRider(riderPage, fixture);
      await expect(riderPage.getByTestId('batch-hold-countdown')).toBeVisible({ timeout: 20_000 });
      await expect(riderPage.locator('[data-testid="pickup-code-entry"]')).toHaveCount(0);
      await expect(riderPage.getByTestId(`rider-stop-${fixture.candidateId}`)).toBeVisible();

      // Seed the expiry boundary in the database and run the periodic resolver
      // (the same RPC the minute cron drives while a rider may be offline).
      const expiredAt = new Date(Date.parse(await dbNowIso()) - 5_000).toISOString();
      const { error: expireErr } = await supabase
        .from('batch_holds')
        .update({ expires_at: expiredAt })
        .eq('id', hold.id);
      if (expireErr) throw new Error(`[e2e] Failed to expire hold: ${expireErr.message}`);
      const { error: resolveErr } = await supabase.rpc('resolve_expired_batch_holds', {
        p_limit: 200,
      });
      if (resolveErr) {
        throw new Error(`[e2e] Failed to run expiry resolver: ${resolveErr.message}`);
      }

      await expect
        .poll(async () => (await latestHold(fixture.rider.id, fixture.activeId, fixture.candidateId))?.outcome, {
          timeout: 15_000,
        })
        .toBe('expired');

      const [activeAfter, candidateAfter] = await Promise.all([
        getOrder(fixture.activeId),
        getOrder(fixture.candidateId),
      ]);
      expect(activeAfter.rider_id).toBe(fixture.rider.id);
      expect(activeAfter.batch_id).toBeNull();
      expect(activeAfter.rider_earning).toBe(52);
      expect(activeAfter.restaurant_arrived_at).toBeTruthy();
      expect(activeAfter.order_status).toBe('ready');
      expect(candidateAfter.rider_id).toBeNull();
      expect(candidateAfter.batch_id).toBeNull();
      expect(candidateAfter.rider_earning).toBeNull();
      expect(candidateAfter.order_status).toBe('preparing');

      const { data: batchAfter, error: batchErr } = await supabase
        .from('batches')
        .select('id')
        .eq('id', hold.batch_id)
        .maybeSingle();
      if (batchErr) throw new Error(`[e2e] Failed to read batch: ${batchErr.message}`);
      expect(batchAfter).toBeNull();

      // Reconnect: candidate is gone from the trip, countdown gone, the
      // original order is solo again with pickup unlocked at its original pay.
      await riderPage.reload();
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible({
        timeout: 30_000,
      });
      await expect(riderPage.getByTestId('batch-hold-countdown')).toHaveCount(0);
      await expect(riderPage.getByTestId(`rider-stop-${fixture.candidateId}`)).toHaveCount(0);
      await expect(riderPage.getByText(fixture.candidateCustomerName)).toHaveCount(0);
      await expect(riderPage.getByText(fixture.activeCustomerName)).toBeVisible({
        timeout: 20_000,
      });
      await expect(riderPage.locator('[data-testid="pickup-code-entry"]')).toHaveCount(1);
      await expect(riderPage.getByText(HOLD_LOCKED_MESSAGE, { exact: true })).toHaveCount(0);
    } finally {
      await riderContext.close().catch(() => {});
      await cleanupHoldFixtures(
        [fixture.activeId, fixture.candidateId],
        fixture.rider.id,
      );
      if (originalBatching !== null) {
        await setBatchingEnabled(originalBatching).catch(() => undefined);
      }
    }
  });
});

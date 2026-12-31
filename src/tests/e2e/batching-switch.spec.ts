import type { Page } from '@playwright/test';
import {
  createRider,
  getOrder,
  seedOrder,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { e2eEnv } from './support/env';
import {
  expect,
  newAdminContext,
  newRiderContext,
  test,
} from './support/fixtures';

interface AppSettingsSnapshot {
  delivery_flat_upto_2_km: number;
  delivery_per_km_above_2: number;
  rider_base_flat_upto_2_km: number;
  rider_base_per_km_above_2: number;
  return_pay_enabled: boolean;
  return_pay_per_km: number;
  peak_pay_enabled: boolean;
  peak_pay_start: string | null;
  peak_pay_end: string | null;
  peak_pay_amount: number;
  batching_enabled: boolean | null;
}

interface RestaurantHoursSnapshot {
  open_time: string | null;
  close_time: string | null;
}

const SETTINGS_SELECT =
  'delivery_flat_upto_2_km, delivery_per_km_above_2, rider_base_flat_upto_2_km, rider_base_per_km_above_2, return_pay_enabled, return_pay_per_km, peak_pay_enabled, peak_pay_start, peak_pay_end, peak_pay_amount, batching_enabled';

async function dbNowIso(): Promise<string> {
  const { data, error } = await supabase.rpc('db_now');
  if (error || typeof data !== 'string') {
    throw new Error(`[e2e] db_now failed: ${error?.message ?? 'non-string result'}`);
  }
  return data;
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
    })
    .eq('id', riderId);
  if (error) throw new Error(`[e2e] Failed to refresh rider location: ${error.message}`);
}

async function saveBatchingSwitch(ownerPage: Page, enabled: boolean): Promise<void> {
  await ownerPage.goto('/admin/settings?tab=delivery');
  await expect(ownerPage.getByRole('heading', { name: 'Delivery & payouts' })).toBeVisible();
  const toggle = ownerPage.getByLabel('Automatic batching');
  await expect(toggle).toBeEnabled({ timeout: 20_000 });
  if (enabled) {
    await toggle.check();
  } else {
    await toggle.uncheck();
  }
  await ownerPage.getByRole('button', { name: /Save delivery settings/i }).click();
  await expect(ownerPage.getByText('Delivery settings saved.')).toBeVisible({
    timeout: 15_000,
  });
  await expect.poll(readBatchingEnabled, { timeout: 10_000 }).toBe(enabled);
}

/** Trigger OrderBroadcast's offer refresh event and wait for its server action. */
async function triggerOffersRefresh(page: Page): Promise<void> {
  const responsePromise = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && response.url().includes('/rider/dashboard'),
    { timeout: 20_000 },
  );
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('rider-offer-refresh'));
  });
  await responsePromise;
}

async function openDashboard(page: Page): Promise<void> {
  await page.goto('/rider/dashboard');
  await expect(page.getByText('Terminal', { exact: true })).toBeVisible({ timeout: 30_000 });
}

test.describe('Owner automatic batching switch', () => {
  test('turning the switch off stops second-order offers, keeps first-order dispatch, and turning it on restores batching', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(180_000);

    const { data: appSnap, error: appErr } = await supabase
      .from('app_settings')
      .select(SETTINGS_SELECT)
      .eq('id', 'global')
      .single();
    if (appErr || !appSnap) {
      throw new Error(`[e2e] Failed to snapshot app_settings: ${appErr?.message ?? 'no row'}`);
    }
    const originalApp = appSnap as unknown as AppSettingsSnapshot;

    const { data: hoursSnap, error: hoursErr } = await supabase
      .from('restaurant_settings')
      .select('open_time, close_time')
      .eq('id', 1)
      .single();
    if (hoursErr || !hoursSnap) {
      throw new Error(`[e2e] Failed to snapshot restaurant_settings: ${hoursErr?.message ?? 'no row'}`);
    }
    const originalHours = hoursSnap as unknown as RestaurantHoursSnapshot;

    // Start from the default-on baseline so the owner's first save turns it off.
    if (originalApp.batching_enabled !== true) {
      const { error } = await supabase
        .from('app_settings')
        .update({ batching_enabled: true })
        .eq('id', 'global');
      if (error) throw new Error(`[e2e] Failed to reset batching_enabled: ${error.message}`);
    }

    const suffix = uniqueSuffix();
    const nowMs = Date.parse(await dbNowIso());
    const pastIso = (minutes: number) => new Date(nowMs - minutes * 60_000).toISOString();
    const futureIso = (minutes: number) => new Date(nowMs + minutes * 60_000).toISOString();
    const restoLat = e2eEnv.restoLat;
    const restoLng = e2eEnv.restoLng;

    const activeRider = await createRider({
      name: `E2E Switch Active Rider ${suffix}`,
      phone: uniquePhone('93'),
      isOnline: true,
    });
    resources.riderIds.push(activeRider.id);
    const idleRider = await createRider({
      name: `E2E Switch Idle Rider ${suffix}`,
      phone: uniquePhone('94'),
      isOnline: true,
    });
    resources.riderIds.push(idleRider.id);

    const activeCustomerName = `E2E Switch Active ${suffix}`;
    const candidateAName = `E2E Switch Candidate A ${suffix}`;
    const candidateBName = `E2E Switch Candidate B ${suffix}`;
    const activePhone = uniquePhone('92');
    const candidateAPhone = uniquePhone('92');
    const candidateBPhone = uniquePhone('92');
    resources.customerPhones.push(activePhone, candidateAPhone, candidateBPhone);

    const activeOrderId = await seedOrder({
      customerName: activeCustomerName,
      phone: activePhone,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: activeRider.id,
      riderEarning: 25,
      lat: restoLat + 0.009,
      lng: restoLng,
      distanceKm: 1.2,
      durationSeconds: 300,
      createdAt: pastIso(20),
    });
    resources.orderIds.push(activeOrderId);
    await updateOrderFields(activeOrderId, {
      prep_deadline: futureIso(30),
      eta_minutes: 35,
      accepted_at: pastIso(18),
      rider_accepted_at: pastIso(18),
      food_ready_at: pastIso(1),
    });

    // Candidate A is the earlier unassigned ready order: the idle rider accepts
    // it as a normal first-order delivery while automatic batching is off.
    const candidateAId = await seedOrder({
      customerName: candidateAName,
      phone: candidateAPhone,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: null,
      riderEarning: 20,
      lat: restoLat + 0.004,
      lng: restoLng,
      distanceKm: 0.6,
      durationSeconds: 180,
      createdAt: pastIso(10),
    });
    resources.orderIds.push(candidateAId);
    await updateOrderFields(candidateAId, {
      prep_deadline: futureIso(45),
      eta_minutes: 40,
      food_ready_at: pastIso(1),
    });

    const candidateBId = await seedOrder({
      customerName: candidateBName,
      phone: candidateBPhone,
      orderStatus: 'ready',
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      riderId: null,
      riderEarning: 20,
      lat: restoLat + 0.004,
      lng: restoLng + 0.0005,
      distanceKm: 0.6,
      durationSeconds: 180,
      createdAt: pastIso(5),
    });
    resources.orderIds.push(candidateBId);
    await updateOrderFields(candidateBId, {
      prep_deadline: futureIso(45),
      eta_minutes: 40,
      food_ready_at: pastIso(1),
    });

    await refreshRiderLocation(activeRider.id, restoLat, restoLng);

    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    // Rider pages run location tracking while carrying an active order; give
    // them the restaurant fix so watch errors cannot flip the fixture offline.
    const restaurantPoint = { latitude: restoLat, longitude: restoLng };
    const activeContext = await newRiderContext(browser, activeRider, {
      geolocation: restaurantPoint,
    });
    const activePage = await activeContext.newPage();
    const idleContext = await newRiderContext(browser, idleRider, {
      geolocation: restaurantPoint,
    });
    const idlePage = await idleContext.newPage();

    try {
      // ── 1. Owner switches Automatic batching off ─────────────────────────
      await saveBatchingSwitch(ownerPage, false);

      // ── 2. Active rider with one ready order gets no second-order offer ──
      await openDashboard(activePage);
      await expect(activePage.getByText(activeCustomerName)).toBeVisible({ timeout: 20_000 });
      await triggerOffersRefresh(activePage);
      await expect(activePage.locator('[data-testid="second-order-offer"]')).toHaveCount(0);

      // ── 3. Idle rider still sees and accepts a first-order offer ─────────
      await openDashboard(idlePage);
      let sawCandidateA = false;
      for (let attempt = 0; attempt < 15; attempt++) {
        const modal = idlePage.locator('[data-testid="broadcast-offer"]');
        await expect(modal).toBeVisible({ timeout: 30_000 });
        const offeredId = await modal.getAttribute('data-order-id');
        if (offeredId === candidateAId) {
          sawCandidateA = true;
          break;
        }
        await idlePage.locator('[data-testid="broadcast-reject-btn"]').click();
        await expect(modal).toBeHidden({ timeout: 10_000 });
        await idlePage.reload();
        await expect(idlePage.getByText('Terminal', { exact: true })).toBeVisible({
          timeout: 30_000,
        });
      }
      expect(sawCandidateA, 'idle rider should receive the fixture first-order offer').toBe(true);

      const firstOrderOffer = idlePage.locator(
        `[data-testid="broadcast-offer"][data-order-id="${candidateAId}"]`,
      );
      await expect(firstOrderOffer).toBeVisible({ timeout: 20_000 });
      await firstOrderOffer.locator('[data-testid="broadcast-accept-btn"]').click();
      await expect
        .poll(async () => (await getOrder(candidateAId)).rider_id, { timeout: 20_000 })
        .toBe(idleRider.id);
      expect((await getOrder(candidateAId)).batch_id).toBeNull();

      // With the switch still off, the active rider still has no second-order
      // offer and no batch was created.
      await triggerOffersRefresh(activePage);
      await expect(activePage.locator('[data-testid="second-order-offer"]')).toHaveCount(0);
      const activeWhileOff = await getOrder(activeOrderId);
      expect(activeWhileOff.batch_id).toBeNull();
      expect((await getOrder(candidateBId)).rider_id).toBeNull();

      // ── 4. Owner switches Automatic batching back on ─────────────────────
      await refreshRiderLocation(activeRider.id, restoLat, restoLng);
      await saveBatchingSwitch(ownerPage, true);

      // ── 5. Eligible second-order offer returns and can be accepted ───────
      let sawCandidateB = false;
      for (let attempt = 0; attempt < 15; attempt++) {
        await triggerOffersRefresh(activePage);
        const card = activePage.locator('[data-testid="second-order-offer"]');
        await expect(card).toBeVisible({ timeout: 35_000 });
        const offeredId = await card.getAttribute('data-order-id');
        if (offeredId === candidateBId) {
          sawCandidateB = true;
          break;
        }
        await card.locator('[data-testid="second-order-decline-btn"]').click();
        await expect(card).toBeHidden({ timeout: 10_000 });
      }
      expect(sawCandidateB, 'active rider should receive the fixture second-order offer').toBe(
        true,
      );

      const secondOrderOffer = activePage.locator(
        `[data-testid="second-order-offer"][data-order-id="${candidateBId}"]`,
      );
      await expect(secondOrderOffer).toBeVisible({ timeout: 20_000 });
      await secondOrderOffer.locator('[data-testid="second-order-accept-btn"]').click();

      await expect
        .poll(async () => (await getOrder(candidateBId)).rider_id, { timeout: 20_000 })
        .toBe(activeRider.id);

      const [activeAfter, candidateAfter] = await Promise.all([
        getOrder(activeOrderId),
        getOrder(candidateBId),
      ]);
      expect(candidateAfter.rider_id).toBe(activeRider.id);
      expect(candidateAfter.batch_id).toBeTruthy();
      expect(activeAfter.batch_id).toBe(candidateAfter.batch_id);

      const { data: batchRow, error: batchErr } = await supabase
        .from('batches')
        .select('id, rider_id, order_ids')
        .eq('id', activeAfter.batch_id!)
        .single();
      if (batchErr || !batchRow) {
        throw new Error(`[e2e] Failed to read batch row: ${batchErr?.message ?? 'no row'}`);
      }
      expect(batchRow.rider_id).toBe(activeRider.id);
      expect([...(batchRow.order_ids as string[])].sort()).toEqual(
        [activeOrderId, candidateBId].sort(),
      );
    } finally {
      await ownerContext.close().catch(() => {});
      await activeContext.close().catch(() => {});
      await idleContext.close().catch(() => {});
      await supabase
        .from('app_settings')
        .update({
          delivery_flat_upto_2_km: originalApp.delivery_flat_upto_2_km,
          delivery_per_km_above_2: originalApp.delivery_per_km_above_2,
          rider_base_flat_upto_2_km: originalApp.rider_base_flat_upto_2_km,
          rider_base_per_km_above_2: originalApp.rider_base_per_km_above_2,
          return_pay_enabled: originalApp.return_pay_enabled,
          return_pay_per_km: originalApp.return_pay_per_km,
          peak_pay_enabled: originalApp.peak_pay_enabled,
          peak_pay_start: originalApp.peak_pay_start,
          peak_pay_end: originalApp.peak_pay_end,
          peak_pay_amount: originalApp.peak_pay_amount,
          batching_enabled: originalApp.batching_enabled,
        })
        .eq('id', 'global');
      await supabase
        .from('restaurant_settings')
        .update({
          open_time: originalHours.open_time,
          close_time: originalHours.close_time,
        })
        .eq('id', 1);
    }
  });
});

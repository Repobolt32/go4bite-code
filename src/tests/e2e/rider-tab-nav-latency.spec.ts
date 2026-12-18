import { createRider, uniquePhone, uniqueSuffix } from './support/db';
import { expect, newRiderContext, test } from './support/fixtures';

/**
 * Regression test for Spec #146 (#147, #149, #151):
 * - Healthy History and Earnings tab switches use abortable GET routes and render promptly.
 * - Simulated stalled/failed reads surface error + Retry states (never empty-list or stuck
 *   skeletons) and recover cleanly on Retry without relaunching.
 */
test.describe('Rider tab navigation latency and retry recovery (Spec #146)', () => {
  test('healthy History and Earnings tab switches load via GET routes within budget', async ({
    browser,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const rider = await createRider({
      name: `E2E Nav Rider ${suffix}`,
      phone: uniquePhone('96'),
    });
    resources.riderIds.push(rider.id);

    const riderContext = await newRiderContext(browser, rider);
    const riderPage = await riderContext.newPage();

    try {
      await riderPage.goto('/rider/dashboard');
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible({
        timeout: 20_000,
      });

      const historyResponsePromise = riderPage.waitForResponse(
        (res) => res.url().includes('/api/rider/history') && res.request().method() === 'GET',
      );
      const historyStart = Date.now();
      await riderPage.getByRole('button', { name: 'History' }).click();
      const historyResponse = await historyResponsePromise;
      expect(historyResponse.status()).toBe(200);
      await expect(riderPage.getByRole('heading', { name: 'Last 24 Hours' })).toBeVisible();
      const historyElapsedMs = Date.now() - historyStart;
      expect(historyElapsedMs).toBeLessThanOrEqual(5_000);
      await expect(riderPage.getByTestId('history-error')).toBeHidden();

      const earningsResponsePromise = riderPage.waitForResponse(
        (res) => res.url().includes('/api/rider/earnings') && res.request().method() === 'GET',
      );
      const earningsStart = Date.now();
      await riderPage.getByRole('button', { name: 'Earnings' }).click();
      const earningsResponse = await earningsResponsePromise;
      expect(earningsResponse.status()).toBe(200);
      await expect(riderPage.getByTestId('kpi-total-income')).toBeVisible();
      const earningsElapsedMs = Date.now() - earningsStart;
      expect(earningsElapsedMs).toBeLessThanOrEqual(5_000);
      await expect(riderPage.getByTestId('earnings-error')).toBeHidden();
    } finally {
      await riderContext.close();
    }
  });

  test('failed History and Earnings reads show honest Retry states and recover on Retry', async ({
    browser,
    resources,
  }) => {
    const suffix = uniqueSuffix();
    const rider = await createRider({
      name: `E2E Retry Rider ${suffix}`,
      phone: uniquePhone('95'),
    });
    resources.riderIds.push(rider.id);

    const riderContext = await newRiderContext(browser, rider);
    const riderPage = await riderContext.newPage();

    try {
      let historyCalls = 0;
      await riderPage.route('**/api/rider/history*', async (route) => {
        historyCalls += 1;
        if (historyCalls === 1) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              success: false,
              authExpired: false,
              error: 'History temporarily unavailable',
            }),
          });
          return;
        }
        await route.continue();
      });

      let earningsCalls = 0;
      await riderPage.route('**/api/rider/earnings*', async (route) => {
        earningsCalls += 1;
        if (earningsCalls === 1) {
          await route.fulfill({
            status: 503,
            contentType: 'application/json',
            body: JSON.stringify({
              success: false,
              authExpired: false,
              error: 'Earnings temporarily unavailable',
            }),
          });
          return;
        }
        await route.continue();
      });

      await riderPage.goto('/rider/dashboard');
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible({
        timeout: 20_000,
      });

      await riderPage.getByRole('button', { name: 'History' }).click();
      await expect(riderPage.getByTestId('history-error')).toBeVisible();
      await expect(riderPage.getByTestId('history-retry')).toBeVisible();
      await expect(riderPage.getByText('No trips in the last 24 hours')).toBeHidden();

      await riderPage.getByTestId('history-retry').click();
      await expect(riderPage.getByRole('heading', { name: 'Last 24 Hours' })).toBeVisible();
      await expect(riderPage.getByTestId('history-error')).toBeHidden();
      expect(historyCalls).toBe(2);

      await riderPage.getByRole('button', { name: 'Earnings' }).click();
      await expect(riderPage.getByTestId('earnings-error')).toBeVisible();
      await expect(riderPage.getByTestId('earnings-retry')).toBeVisible();
      await expect(riderPage.getByTestId('earnings-loading')).toBeHidden();

      await riderPage.getByTestId('earnings-retry').click();
      await expect(riderPage.getByTestId('kpi-total-income')).toBeVisible();
      await expect(riderPage.getByTestId('earnings-error')).toBeHidden();
      expect(earningsCalls).toBe(2);
    } finally {
      await riderPage.unrouteAll({ behavior: 'ignoreErrors' }).catch(() => {});
      await riderContext.close();
    }
  });
});

import type { Page, Request } from '@playwright/test';
import { expect, newAdminContext, test } from './support/fixtures';

interface RecordedRequests {
  actionIds: string[];
  snapshotGets: string[];
  legacyAdvisoryGets: string[];
}

function trackDashboardRequests(page: Page) {
  const recorded: RecordedRequests = {
    actionIds: [],
    snapshotGets: [],
    legacyAdvisoryGets: [],
  };
  const listener = (request: Request) => {
    if (request.method() === 'POST') {
      const header = request.headers()['next-action'];
      if (header) {
        for (const id of header.split(',').map((part) => part.trim()).filter(Boolean)) {
          recorded.actionIds.push(id);
        }
      }
      return;
    }
    if (request.method() === 'GET') {
      const pathname = new URL(request.url()).pathname;
      if (pathname === '/api/admin/dashboard-snapshot') {
        recorded.snapshotGets.push(request.url());
      } else if (
        pathname === '/api/admin/orders' ||
        pathname === '/api/admin/batch-recommendations' ||
        pathname === '/api/admin/lost-batch-alerts' ||
        pathname === '/api/admin/pending-returns'
      ) {
        recorded.legacyAdvisoryGets.push(pathname);
      }
    }
  };
  page.on('request', listener);
  return {
    recorded,
    clear: () => {
      recorded.actionIds.length = 0;
      recorded.snapshotGets.length = 0;
      recorded.legacyAdvisoryGets.length = 0;
    },
    stop: () => page.off('request', listener),
  };
}

test.describe('Orders dashboard request budget @smoke', () => {
  test('authenticated orders dashboard load makes one consolidated snapshot and <= 1 Server Action', async ({
    browser,
  }) => {
    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const tracked = trackDashboardRequests(ownerPage);
    try {
      await ownerPage.goto('/admin/orders');
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();

      await expect
        .poll(() => tracked.recorded.snapshotGets.length, { timeout: 20_000 })
        .toBe(1);
      await ownerPage.waitForLoadState('networkidle');

      expect(tracked.recorded.snapshotGets).toHaveLength(1);
      expect(tracked.recorded.legacyAdvisoryGets).toHaveLength(0);
      expect(tracked.recorded.actionIds.length).toBeLessThanOrEqual(1);

      test.info().annotations.push({
        type: 'request-budget',
        description: JSON.stringify({
          surface: 'load',
          snapshotGets: tracked.recorded.snapshotGets.length,
          serverActions: tracked.recorded.actionIds.length,
        }),
      });
    } finally {
      tracked.stop();
      await ownerContext.close();
    }
  });

  test('client navigation from menu into orders fires one consolidated snapshot within budget', async ({
    browser,
  }) => {
    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const tracked = trackDashboardRequests(ownerPage);
    try {
      await ownerPage.goto('/admin/orders');
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();
      await ownerPage.waitForLoadState('networkidle');

      await ownerPage.getByRole('link', { name: 'Menu Editor', exact: true }).click();
      await expect(ownerPage).toHaveURL(/\/admin\/menu$/);
      await expect(ownerPage.getByText('Menu Management')).toBeVisible();
      await ownerPage.waitForLoadState('networkidle');

      tracked.clear();
      await ownerPage.getByRole('link', { name: 'Orders', exact: true }).click();
      await expect(ownerPage).toHaveURL(/\/admin\/orders$/);
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();

      await expect
        .poll(() => tracked.recorded.snapshotGets.length, { timeout: 20_000 })
        .toBe(1);
      await ownerPage.waitForLoadState('networkidle');

      expect(tracked.recorded.snapshotGets).toHaveLength(1);
      expect(tracked.recorded.legacyAdvisoryGets).toHaveLength(0);
      expect(tracked.recorded.actionIds.length).toBeLessThanOrEqual(1);

      test.info().annotations.push({
        type: 'request-budget',
        description: JSON.stringify({
          surface: 'client-navigation',
          snapshotGets: tracked.recorded.snapshotGets.length,
          serverActions: tracked.recorded.actionIds.length,
        }),
      });
    } finally {
      tracked.stop();
      await ownerContext.close();
    }
  });
});

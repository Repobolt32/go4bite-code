import fs from 'node:fs';
import path from 'node:path';
import type { Page, Request } from '@playwright/test';
import { expect, newAdminContext, test } from './support/fixtures';

interface ServerReferenceEntry {
  filename?: string;
  exportedName?: string;
}

interface ServerReferenceManifest {
  node?: Record<string, ServerReferenceEntry>;
}

const MANIFEST_CANDIDATES = [
  '.next/server/server-reference-manifest.json',
  '.next/dev/server/server-reference-manifest.json',
  '.next/server/app/admin/orders/page/server-reference-manifest.json',
  '.next/dev/server/app/admin/orders/page/server-reference-manifest.json',
];

/** Resolve the compiled Server Action ids for a given action export (prod or dev build). */
function resolveActionIds(exportedName: string): string[] {
  const ids = new Set<string>();
  for (const relativePath of MANIFEST_CANDIDATES) {
    const fullPath = path.resolve(process.cwd(), relativePath);
    if (!fs.existsSync(fullPath)) continue;
    const manifest = JSON.parse(fs.readFileSync(fullPath, 'utf8')) as ServerReferenceManifest;
    for (const [id, entry] of Object.entries(manifest.node ?? {})) {
      if (
        entry.filename?.replace(/\\/g, '/').endsWith('src/app/actions/ownerActions.ts') &&
        entry.exportedName === exportedName
      ) {
        ids.add(id);
      }
    }
  }
  if (ids.size === 0) {
    throw new Error(
      `Could not resolve Server Action id for ${exportedName} from .next manifests; run the prod-mode server build first.`,
    );
  }
  return [...ids];
}

function assertActionBudget(actions: RecordedAction[], snapshotIds: string[]) {
  const allActionIds = actions.map((action) => action.id);
  const otherActionIds = new Set(allActionIds.filter((id) => !snapshotIds.includes(id)));
  // Combined budget with the admin layout snapshot ticket (#134): one
  // dashboard snapshot + one layout snapshot = 2 post-hydration calls.
  // Until #134 lands, the legacy layout still issues its three separate reads
  // (seen on mount and again after settings resolve: up to 6 calls), while the
  // dashboard contribution stays exactly one.
  const layoutBudget = otherActionIds.size <= 1 ? 1 : 6;
  const totalBudget = 1 + layoutBudget;
  if (layoutBudget === 1) {
    expect(allActionIds.length).toBeLessThanOrEqual(2);
  }
  expect(allActionIds.length).toBeLessThanOrEqual(totalBudget);
  return { allActionIds, otherActionIds };
}

interface RecordedAction {
  id: string;
  url: string;
}

function trackServerActions(page: Page) {
  const actions: RecordedAction[] = [];
  const listener = (request: Request) => {
    if (request.method() !== 'POST') return;
    const header = request.headers()['next-action'];
    if (!header) return;
    for (const id of header.split(',').map((part) => part.trim()).filter(Boolean)) {
      actions.push({ id, url: request.url() });
    }
  };
  page.on('request', listener);
  return {
    actions,
    count: (ids: string[]) => actions.filter((action) => ids.includes(action.id)).length,
    clear: () => {
      actions.length = 0;
    },
    stop: () => page.off('request', listener),
  };
}

test.describe('Orders dashboard Server Action request budget @smoke', () => {
  test('authenticated orders dashboard load makes one snapshot call and stays within the action budget', async ({
    browser,
  }) => {
    const snapshotIds = resolveActionIds('getOwnerDashboardSnapshot');
    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const tracked = trackServerActions(ownerPage);
    try {
      await ownerPage.goto('/admin/orders');
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();

      await expect
        .poll(() => tracked.count(snapshotIds), { timeout: 20_000 })
        .toBe(1);
      await ownerPage.waitForLoadState('networkidle');

      expect(tracked.count(snapshotIds)).toBe(1);

      const { allActionIds, otherActionIds } = assertActionBudget(
        tracked.actions,
        snapshotIds,
      );

      test.info().annotations.push({
        type: 'server-action-counts',
        description: JSON.stringify({
          surface: 'load',
          dashboardSnapshot: tracked.count(snapshotIds),
          total: allActionIds.length,
          otherActionIds: [...otherActionIds],
        }),
      });
    } finally {
      tracked.stop();
      await ownerContext.close();
    }
  });

  test('client navigation from menu into orders fires one snapshot call within the budget', async ({
    browser,
  }) => {
    const snapshotIds = resolveActionIds('getOwnerDashboardSnapshot');
    const ownerContext = await newAdminContext(browser);
    const ownerPage = await ownerContext.newPage();
    const tracked = trackServerActions(ownerPage);
    try {
      // Warm the server and exercise the menu -> orders navigation path.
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
        .poll(() => tracked.count(snapshotIds), { timeout: 20_000 })
        .toBe(1);
      await ownerPage.waitForLoadState('networkidle');

      expect(tracked.count(snapshotIds)).toBe(1);
      const { allActionIds, otherActionIds } = assertActionBudget(
        tracked.actions,
        snapshotIds,
      );

      test.info().annotations.push({
        type: 'server-action-counts',
        description: JSON.stringify({
          surface: 'client-navigation',
          dashboardSnapshot: tracked.count(snapshotIds),
          total: allActionIds.length,
          otherActionIds: [...otherActionIds],
        }),
      });
    } finally {
      tracked.stop();
      await ownerContext.close();
    }
  });
});

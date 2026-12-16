import { test as base, expect, type Browser, type BrowserContext } from '@playwright/test';
import {
  deleteCustomerByPhones,
  deleteOrder,
  deleteOrdersByPhones,
  deleteRider,
  deleteRiderBatches,
  deleteRiderSettlements,
  supabase,
  type E2ERider,
} from './db';
import { mintAdminToken, mintRiderToken } from './auth';
import { e2eEnv } from './env';

export interface E2EResources {
  orderIds: string[];
  customerPhones: string[];
  riderIds: string[];
}

export interface E2EFixtures {
  /** Track rows created by the test; torn down in reverse dependency order. */
  resources: E2EResources;
}

/**
 * Cleanup runs even when the test fails mid-journey: orders first (cascade
 * covers items, pickup codes, returns), then customers by phone, then riders
 * (after their batches and settlement rows).
 */
export const test = base.extend<E2EFixtures>({
  // Playwright requires the fixture argument to be a destructuring pattern.
  resources: async ({}, runTest) => {
    const resources: E2EResources = { orderIds: [], customerPhones: [], riderIds: [] };
    await runTest(resources);

    for (const orderId of resources.orderIds) {
      try {
        await deleteOrder(orderId);
      } catch (err) {
        console.warn(`[e2e cleanup] failed to delete order ${orderId}:`, err);
      }
    }
    try {
      await deleteOrdersByPhones(resources.customerPhones);
    } catch (err) {
      console.warn('[e2e cleanup] failed to delete orders by phone:', err);
    }
    try {
      await deleteCustomerByPhones(resources.customerPhones);
    } catch (err) {
      console.warn('[e2e cleanup] failed to delete customers:', err);
    }
    for (const riderId of resources.riderIds) {
      try {
        const { count } = await supabase
          .from('orders')
          .select('id', { count: 'exact', head: true })
          .eq('rider_id', riderId);
        if ((count ?? 0) === 0) {
          // Clear per-rider rows that restrict rider deletion (batches and
          // settlement ledger) only after all of the rider's orders are gone.
          await deleteRiderBatches(riderId);
          await deleteRiderSettlements(riderId);
          await deleteRider(riderId);
        } else {
          console.warn(`[e2e cleanup] rider ${riderId} still referenced by ${count} order(s)`);
        }
      } catch (err) {
        console.warn(`[e2e cleanup] failed to delete rider ${riderId}:`, err);
      }
    }
  },
});

export interface GeoPoint {
  latitude: number;
  longitude: number;
}

/** Extra browser context for a second/third user in a multi-user journey. */
export async function newRoleContext(
  browser: Browser,
  options: { baseURL: string; geolocation?: GeoPoint }
): Promise<BrowserContext> {
  return browser.newContext({
    baseURL: options.baseURL,
    ...(options.geolocation
      ? { geolocation: options.geolocation, permissions: ['geolocation'] }
      : {}),
  });
}

/** Owner context authenticated with a freshly minted admin token. */
export async function newAdminContext(
  browser: Browser,
  baseURL: string = e2eEnv.baseURL
): Promise<BrowserContext> {
  const context = await newRoleContext(browser, { baseURL });
  await context.addCookies([
    {
      name: 'admin_session',
      value: await mintAdminToken(),
      url: baseURL,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  return context;
}

/** Rider context authenticated with a freshly minted rider token. */
export async function newRiderContext(
  browser: Browser,
  rider: E2ERider,
  options: { baseURL?: string; geolocation?: GeoPoint } = {}
): Promise<BrowserContext> {
  const baseURL = options.baseURL ?? e2eEnv.baseURL;
  const context = await newRoleContext(browser, {
    baseURL,
    geolocation: options.geolocation,
  });
  await context.addCookies([
    {
      name: 'rider_session',
      value: await mintRiderToken(rider),
      url: baseURL,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  return context;
}

export { expect };

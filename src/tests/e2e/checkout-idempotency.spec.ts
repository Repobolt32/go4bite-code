import {
  getOrder,
  supabase,
  uniquePhone,
  uniqueSuffix,
} from './support/db';
import { e2eEnv } from './support/env';
import { expect, test } from './support/fixtures';

/**
 * Checkout money-safety through the real UI: a lost createOrder response
 * (server committed, browser saw a network failure) must be retried with the
 * same persisted idempotency key, and a rapid double-click on the retry must
 * still leave exactly one order row.
 */
test.describe('Checkout idempotency @smoke', () => {
  test('lost createOrder response retried with a rapid double-click creates one order', async ({
    page,
    resources,
  }) => {
    test.setTimeout(180_000);
    const suffix = uniqueSuffix();
    const customerName = `E2E Idem ${suffix}`;
    const phone = uniquePhone('91');
    resources.customerPhones.push(phone);

    const deliveryPoint = {
      latitude: e2eEnv.restoLat + 0.01,
      longitude: e2eEnv.restoLng,
    };
    await page.context().grantPermissions(['geolocation']);
    await page.context().setGeolocation(deliveryPoint);

    await page.goto('/');
    const addButton = page.locator('button[aria-label^="Add "]').first();
    await expect(addButton).toBeVisible();
    await addButton.click();
    const checkoutLink = page.locator('a[href="/checkout"]').first();
    await expect(checkoutLink).toBeVisible();
    await checkoutLink.click();
    await expect(page).toHaveURL(/\/checkout$/);

    await page.locator('#customer-name').fill(customerName);
    await page.locator('#customer-phone').fill(phone);
    await page.getByTestId('delivery-location-row').click();
    await expect(page.getByTestId('add-address-sheet')).toBeVisible();
    await page.locator('#delivery-address').fill('123 E2E Lane, Test City');
    await page.getByTestId('use-current-location-btn').click();
    await expect(page.getByText('Location Verified (In Range)')).toBeVisible({
      timeout: 25_000,
    });
    await page.getByTestId('address-sheet-close').click();
    await expect(page.getByTestId('add-address-sheet')).toBeHidden();

    let intercepted = false;
    let resolveAborted: () => void = () => {};
    const firstAborted = new Promise<void>((resolve) => {
      resolveAborted = resolve;
    });

    await page.route('**/*', async (route) => {
      const request = route.request();
      if (!intercepted && request.method() === 'POST') {
        const body = request.postData() ?? '';
        if (body.includes('idempotency_key')) {
          intercepted = true;
          try {
            // Let the server action commit the order, then drop the response.
            await route.fetch();
          } catch {
            // The retry must still work when the failed request was not served.
          }
          try {
            await route.abort('failed');
          } catch {
            // Navigation/abort may already have settled the route.
          }
          resolveAborted();
          return;
        }
      }
      await route.continue();
    });

    const codButton = page.getByRole('button', { name: /Cash on Delivery/i });
    const priceConfirm = page.locator('[data-testid="price-confirm"]');
    await expect(codButton).toBeEnabled({ timeout: 30_000 });
    await codButton.click();

    await expect
      .poll(
        async () => {
          if (intercepted) return 'intercepted';
          if (await priceConfirm.isVisible()) return 'price-confirm';
          return 'pending';
        },
        { timeout: 60_000 }
      )
      .not.toBe('pending');
    if (await priceConfirm.isVisible()) {
      await priceConfirm.click();
    }
    await expect.poll(() => intercepted, { timeout: 60_000 }).toBe(true);
    await firstAborted;

    // The server committed the order even though the browser lost the reply.
    let createdOrderId = '';
    await expect
      .poll(
        async () => {
          const { data, error } = await supabase
            .from('orders')
            .select('id')
            .eq('customer_phone', phone);
          if (error) throw new Error(`[e2e] order lookup failed: ${error.message}`);
          const rows = data ?? [];
          if (rows.length > 0) createdOrderId = rows[0].id as string;
          return rows.length;
        },
        { timeout: 30_000 }
      )
      .toBe(1);

    // Once the failed attempt settles, the form becomes retryable again.
    await expect(codButton).toBeEnabled({ timeout: 60_000 });
    await codButton.dblclick();
    await page.waitForURL(/\/checkout\/success/, { timeout: 60_000 });

    const orderId = new URL(page.url()).searchParams.get('order_id');
    expect(orderId).toBeTruthy();
    if (!orderId) throw new Error('missing order id in checkout success URL');
    resources.orderIds.push(orderId);
    expect(orderId).toBe(createdOrderId);

    const { data: rows, error: rowsError } = await supabase
      .from('orders')
      .select('id, idempotency_key')
      .eq('customer_phone', phone);
    if (rowsError) throw new Error(`[e2e] Failed to recount orders: ${rowsError.message}`);
    expect(rows ?? []).toHaveLength(1);
    expect((rows ?? [])[0]?.id).toBe(orderId);
    expect((rows ?? [])[0]?.idempotency_key).toBeTruthy();

    const created = await getOrder(orderId);
    expect(created.payment_method).toBe('cod');
    expect(created.order_status).toBe('confirmed');
  });
});

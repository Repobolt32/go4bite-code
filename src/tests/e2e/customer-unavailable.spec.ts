import path from 'node:path';
import type { BrowserContext, Page } from '@playwright/test';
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
  type GeoPoint,
} from './support/fixtures';

const EVIDENCE_FILE = path.resolve(__dirname, '../../../public/icon-192.png');
const WAIT_MS = 7 * 60_000;

interface CaseRow {
  id: string;
  status: string;
  outcome: string | null;
  wait_started_at: string;
  wait_expires_at: string;
  declared_at: string | null;
  resolved_at: string | null;
  evidence_object_path: string | null;
  evidence_content_type: string | null;
  evidence_size: number | null;
  evidence_uploaded_at: string | null;
  evidence_uploaded_by: string | null;
  dispute_status: string;
  dispute_opened_at: string | null;
  dispute_closed_at: string | null;
  refund_amount: number | string | null;
  return_id: string | null;
}

interface AttemptRow {
  id: string;
  sequence: number;
  attempted_at: string;
}

interface ReturnRow {
  id: string;
  status: string;
  return_leg_earning: number | string;
  created_at: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  handed_back_at: string | null;
}

interface CuOrderRow {
  order_status: string;
  cancelled_by: string | null;
  cancel_reason: string | null;
  cancellation_stage: number | null;
  cancellation_refund_amount: number | string | null;
  payment_method: string | null;
  payment_status: string | null;
  refund_status: string | null;
  rider_earning: number | string | null;
  rider_base_pay: number | string | null;
  rider_return_pay: number | string | null;
  rider_peak_pay: number | string | null;
  customer_arrival_at: string | null;
}

async function getCaseRow(orderId: string): Promise<CaseRow | null> {
  const { data, error } = await supabase
    .from('customer_unavailable_cases')
    .select(
      'id, status, outcome, wait_started_at, wait_expires_at, declared_at, resolved_at, ' +
        'evidence_object_path, evidence_content_type, evidence_size, evidence_uploaded_at, ' +
        'evidence_uploaded_by, dispute_status, dispute_opened_at, dispute_closed_at, ' +
        'refund_amount, return_id',
    )
    .eq('order_id', orderId)
    .maybeSingle();
  if (error) throw new Error(`[e2e] read case ${orderId}: ${error.message}`);
  return (data as unknown as CaseRow | null) ?? null;
}

async function getCuOrder(orderId: string): Promise<CuOrderRow> {
  const { data, error } = await supabase
    .from('orders')
    .select(
      'order_status, cancelled_by, cancel_reason, cancellation_stage, cancellation_refund_amount, ' +
        'payment_method, payment_status, refund_status, rider_earning, rider_base_pay, ' +
        'rider_return_pay, rider_peak_pay, customer_arrival_at',
    )
    .eq('id', orderId)
    .single();
  if (error || !data) {
    throw new Error(`[e2e] read cu order ${orderId}: ${error?.message ?? 'no row'}`);
  }
  return data as unknown as CuOrderRow;
}

async function getAttempts(orderId: string): Promise<AttemptRow[]> {
  const { data, error } = await supabase
    .from('customer_unavailable_call_attempts')
    .select('id, sequence, attempted_at')
    .eq('order_id', orderId)
    .order('sequence', { ascending: true });
  if (error) throw new Error(`[e2e] read attempts ${orderId}: ${error.message}`);
  return (data ?? []) as unknown as AttemptRow[];
}

async function getReturnRow(orderId: string): Promise<ReturnRow | null> {
  const { data, error } = await supabase
    .from('order_returns')
    .select(
      'id, status, return_leg_earning, created_at, confirmed_by, confirmed_at, handed_back_at',
    )
    .eq('order_id', orderId)
    .maybeSingle();
  if (error) throw new Error(`[e2e] read return ${orderId}: ${error.message}`);
  return (data as unknown as ReturnRow | null) ?? null;
}

async function getAlertRow(orderId: string): Promise<{ id: string; status: string } | null> {
  const { data, error } = await supabase
    .from('whatsapp_outbox')
    .select('id, status')
    .eq('order_id', orderId)
    .eq('event_type', 'customer_unavailable_alert')
    .maybeSingle();
  if (error) throw new Error(`[e2e] read alert ${orderId}: ${error.message}`);
  return (data as { id: string; status: string } | null) ?? null;
}

async function getRiderLocation(riderId: string): Promise<{
  lat: number | null;
  lng: number | null;
  updatedAt: string | null;
}> {
  const { data, error } = await supabase
    .from('riders')
    .select('current_location, location_updated_at')
    .eq('id', riderId)
    .single();
  if (error || !data) {
    throw new Error(`[e2e] read rider location ${riderId}: ${error?.message ?? 'no row'}`);
  }
  const location = (data.current_location ?? null) as { lat?: unknown; lng?: unknown } | null;
  return {
    lat: typeof location?.lat === 'number' ? location.lat : null,
    lng: typeof location?.lng === 'number' ? location.lng : null,
    updatedAt: (data.location_updated_at as string | null) ?? null,
  };
}

async function getFacts(orderId: string): Promise<
  Array<{
    source_kind: string;
    amount: number | string | null;
    base_pay: number | string | null;
    return_pay: number | string | null;
    peak_pay: number | string | null;
  }>
> {
  const { data, error } = await supabase
    .from('rider_earnings')
    .select('source_kind, amount, base_pay, return_pay, peak_pay')
    .eq('order_id', orderId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(`[e2e] read rider earnings ${orderId}: ${error.message}`);
  return (data ?? []) as unknown as Array<{
    source_kind: string;
    amount: number | string | null;
    base_pay: number | string | null;
    return_pay: number | string | null;
    peak_pay: number | string | null;
  }>;
}

async function dismissBroadcast(page: Page): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const reject = page.locator('[data-testid="broadcast-reject-btn"]');
    if (await reject.isVisible().catch(() => false)) {
      await reject.click().catch(() => {});
    } else {
      break;
    }
  }
}

async function tapCustomerCall(page: Page, orderId: string): Promise<void> {
  const link = page.locator(`[data-testid="customer-call-link-${orderId}"]`);
  await expect(link).toBeVisible();
  // The link is a tel: anchor; suppress only the browser's external-protocol
  // navigation while still letting React's click handler record the attempt.
  await link.evaluate((el) => {
    el.addEventListener('click', (event) => event.preventDefault(), {
      capture: true,
      once: true,
    });
  });
  await link.click();
}

async function setCropWidth(page: Page, orderId: string, value: number): Promise<void> {
  const slider = page.locator(`[data-testid="customer-crop-w-${orderId}"]`);
  await expect(slider).toBeVisible();
  await slider.evaluate((node, next) => {
    const input = node as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    setter?.call(input, String(next));
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }, value);
}

async function shiftWaitIntoPast(orderId: string, minutes: number): Promise<void> {
  const caseRow = await getCaseRow(orderId);
  if (!caseRow) throw new Error(`[e2e] no case for ${orderId}`);
  const shiftMs = minutes * 60_000;
  const started = new Date(Date.parse(caseRow.wait_started_at) - shiftMs).toISOString();
  const expires = new Date(Date.parse(caseRow.wait_expires_at) - shiftMs).toISOString();
  const { error } = await supabase
    .from('customer_unavailable_cases')
    .update({ wait_started_at: started, wait_expires_at: expires })
    .eq('id', caseRow.id);
  if (error) throw new Error(`[e2e] shift wait ${orderId}: ${error.message}`);
}

test.describe('Customer unavailable cross-role journey', () => {
  test('rider arrives, waits, uploads cropped evidence and declares; owner reviews and rider hands back', async ({
    browser,
    resources,
  }) => {
    test.setTimeout(240_000);
    const suffix = uniqueSuffix();
    const customerName = `E2E CU ${suffix}`;
    const phone = uniquePhone('96');
    resources.customerPhones.push(phone);

    const { data: settingsBefore, error: settingsError } = await supabase
      .from('restaurant_settings')
      .select('cancellation_fee')
      .eq('id', 1)
      .single();
    if (settingsError || !settingsBefore) {
      throw new Error(`[e2e] snapshot restaurant_settings: ${settingsError?.message ?? 'no row'}`);
    }
    const originalFee = settingsBefore.cancellation_fee;

    const { data: appBefore, error: appError } = await supabase
      .from('app_settings')
      .select('rider_base_flat_upto_2_km, rider_base_per_km_above_2')
      .eq('id', 'global')
      .single();
    if (appError || !appBefore) {
      throw new Error(`[e2e] snapshot app_settings: ${appError?.message ?? 'no row'}`);
    }
    const originalBaseFlat = appBefore.rider_base_flat_upto_2_km;
    const originalBasePerKm = appBefore.rider_base_per_km_above_2;

    let ownerContext: BrowserContext | undefined;
    let riderContext: BrowserContext | undefined;

    try {
      const feeError = (
        await supabase.from('restaurant_settings').update({ cancellation_fee: 20 }).eq('id', 1)
      ).error;
      if (feeError) throw new Error(`[e2e] set cancellation fee: ${feeError.message}`);
      const payoutError = (
        await supabase
          .from('app_settings')
          .update({ rider_base_flat_upto_2_km: 20, rider_base_per_km_above_2: 12 })
          .eq('id', 'global')
      ).error;
      if (payoutError) throw new Error(`[e2e] set payout config: ${payoutError.message}`);

      const deliveryPoint: GeoPoint = {
        latitude: e2eEnv.restoLat + 0.01,
        longitude: e2eEnv.restoLng,
      };
      const nowIso = new Date().toISOString();

      const rider = await createRider({
        name: `E2E CU Rider ${suffix}`,
        phone: uniquePhone('95'),
        isOnline: true,
      });
      resources.riderIds.push(rider.id);

      const orderId = await seedOrder({
        customerName,
        phone,
        orderStatus: 'out_for_delivery',
        paymentMethod: 'online',
        paymentStatus: 'paid',
        totalAmount: 500,
        deliveryFee: 40,
        items: [{ id: `cu-item-${suffix}`, name: 'E2E CU Thali', price: 460, quantity: 1 }],
        distanceKm: 2.5,
        durationSeconds: null,
        lat: deliveryPoint.latitude,
        lng: deliveryPoint.longitude,
        riderId: rider.id,
        riderEarning: null,
        paidAt: nowIso,
        createdAt: nowIso,
        updatedAt: nowIso,
        pickupOtpVerifiedAt: nowIso,
        razorpayPaymentId: null,
        razorpayOrderId: null,
        deliveryCodeRequired: false,
      });
      resources.orderIds.push(orderId);

      const { error: payoutFieldsError } = await supabase
        .from('orders')
        .update({
          rider_base_pay: 40,
          rider_return_pay: 8,
          rider_peak_pay: 4,
          rider_earning: 52,
        })
        .eq('id', orderId);
      if (payoutFieldsError) {
        throw new Error(`[e2e] seed payout fields: ${payoutFieldsError.message}`);
      }

      riderContext = await newRiderContext(browser, rider, { geolocation: deliveryPoint });
      const riderPage = await riderContext.newPage();
      await riderPage.goto('/rider/dashboard');
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();
      await dismissBroadcast(riderPage);

      const panel = riderPage.locator(`[data-testid="customer-unavailable-${orderId}"]`);
      await expect(panel).toBeVisible({ timeout: 30_000 });

      // 1. Geolocation at the customer point reaches the DB; arrival succeeds.
      await expect
        .poll(
          async () => {
            const loc = await getRiderLocation(rider.id);
            const fresh =
              loc.updatedAt !== null && Date.now() - Date.parse(loc.updatedAt) < 60_000;
            return (
              loc.lat !== null &&
              loc.lng !== null &&
              Math.abs(loc.lat - deliveryPoint.latitude) < 1e-4 &&
              Math.abs(loc.lng - deliveryPoint.longitude) < 1e-4 &&
              fresh
            );
          },
          { timeout: 30_000 },
        )
        .toBe(true);

      await riderPage.locator(`[data-testid="customer-arrived-btn-${orderId}"]`).click();
      const callLink = riderPage.locator(`[data-testid="customer-call-link-${orderId}"]`);
      await expect(callLink).toBeVisible({ timeout: 30_000 });
      await expect(callLink).toContainText(phone);
      await expect
        .poll(async () => (await getCuOrder(orderId)).customer_arrival_at, { timeout: 15_000 })
        .toBeTruthy();
      await expect(panel).toContainText('Arrived at customer location');

      // 2. First call attempt, then start the 7-minute wait.
      await tapCustomerCall(riderPage, orderId);
      await expect
        .poll(async () => (await getAttempts(orderId)).length, { timeout: 15_000 })
        .toBe(1);
      await expect(riderPage.locator(`[data-testid="customer-attempt-count-${orderId}"]`)).toHaveText(
        /Call attempts: 1/,
      );

      await riderPage.locator(`[data-testid="customer-problem-btn-${orderId}"]`).click();
      const startWaitBtn = riderPage.locator(
        `[data-testid="customer-unavailable-action-btn-${orderId}"]`,
      );
      await expect(startWaitBtn).toBeEnabled();
      await startWaitBtn.click();

      const countdown = riderPage.locator(`[data-testid="customer-wait-countdown-${orderId}"]`);
      await expect(countdown).toBeVisible({ timeout: 30_000 });
      await expect(countdown).not.toHaveText('Wait complete');

      await expect.poll(async () => (await getCaseRow(orderId))?.status).toBe('active');
      const startedCase = await getCaseRow(orderId);
      expect(startedCase?.wait_started_at).toBeTruthy();
      expect(startedCase?.wait_expires_at).toBeTruthy();
      expect(
        Date.parse(startedCase!.wait_expires_at) - Date.parse(startedCase!.wait_started_at),
      ).toBe(WAIT_MS);
      await expect
        .poll(async () => Boolean(await getAlertRow(orderId)), { timeout: 15_000 })
        .toBe(true);
      await expect(riderPage.locator(`[data-testid="customer-alert-status-${orderId}"]`)).toBeVisible();

      // 3. Shift the wait window into the past, reload, and see the elapsed state.
      await shiftWaitIntoPast(orderId, 8);
      await riderPage.reload();
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();
      await dismissBroadcast(riderPage);
      await expect(
        riderPage.locator(`[data-testid="customer-wait-countdown-${orderId}"]`),
      ).toHaveText('Wait complete', { timeout: 30_000 });
      // Delivery stays available while the customer-unavailable wait is active.
      await expect(riderPage.getByRole('button', { name: /Delivered/ }).first()).toBeVisible();

      // 4. Second call attempt, cropped evidence upload, then declaration.
      await tapCustomerCall(riderPage, orderId);
      await expect
        .poll(async () => (await getAttempts(orderId)).length, { timeout: 15_000 })
        .toBe(2);
      await expect(riderPage.locator(`[data-testid="customer-attempt-count-${orderId}"]`)).toHaveText(
        /Call attempts: 2/,
      );

      const evidenceInput = riderPage.locator(`[data-testid="customer-evidence-input-${orderId}"]`);
      await expect(evidenceInput).toBeVisible({ timeout: 30_000 });
      await evidenceInput.setInputFiles(EVIDENCE_FILE);
      await expect(riderPage.getByAltText('Selected call-history screenshot')).toBeVisible();
      await setCropWidth(riderPage, orderId, 0.8);
      await riderPage.locator(`[data-testid="customer-evidence-upload-btn-${orderId}"]`).click();

      await expect
        .poll(async () => (await getCaseRow(orderId))?.evidence_object_path ?? null, {
          timeout: 30_000,
        })
        .toMatch(
          /^customer-unavailable\/[^/]+\/[^/]+\/evidence(-[0-9a-f-]{36})?\.jpe?g$/,
        );
      const uploadedCase = await getCaseRow(orderId);
      expect(uploadedCase?.evidence_content_type).toBe('image/jpeg');
      expect(Number(uploadedCase?.evidence_size)).toBeGreaterThan(0);
      expect(uploadedCase?.evidence_uploaded_at).toBeTruthy();
      expect(uploadedCase?.evidence_uploaded_by).toBe(rider.id);

      const declareBtn = riderPage.locator(`[data-testid="customer-declare-btn-${orderId}"]`);
      await expect(declareBtn).toBeEnabled({ timeout: 30_000 });
      await declareBtn.click();

      await expect
        .poll(async () => (await getOrder(orderId)).order_status, { timeout: 30_000 })
        .toBe('cancelled');

      const declaredOrder = await getCuOrder(orderId);
      expect(declaredOrder).toMatchObject({
        order_status: 'cancelled',
        cancelled_by: 'customer_unreachable',
        cancel_reason: 'Customer unavailable after arrival',
        cancellation_stage: 3,
        payment_method: 'online',
        payment_status: 'requires_refund',
        refund_status: 'none',
      });
      expect(Number(declaredOrder.cancellation_refund_amount)).toBeCloseTo(440, 2);
      expect(Number(declaredOrder.rider_earning)).toBe(40);
      expect(Number(declaredOrder.rider_base_pay)).toBe(40);
      expect(Number(declaredOrder.rider_return_pay)).toBe(0);
      expect(Number(declaredOrder.rider_peak_pay)).toBe(0);

      const declaredCase = await getCaseRow(orderId);
      expect(declaredCase).toMatchObject({
        status: 'declared',
        outcome: 'customer_unavailable',
      });
      expect(declaredCase?.declared_at).toBeTruthy();
      expect(declaredCase?.resolved_at).toBe(declaredCase?.declared_at);
      expect(Number(declaredCase?.refund_amount)).toBeCloseTo(440, 2);
      expect(declaredCase?.evidence_object_path).toBe(uploadedCase?.evidence_object_path);

      const pendingReturn = await getReturnRow(orderId);
      expect(pendingReturn).toMatchObject({
        status: 'pending',
        confirmed_by: null,
        confirmed_at: null,
        handed_back_at: null,
      });
      expect(pendingReturn?.id).toBe(declaredCase?.return_id);
      expect(Number(pendingReturn?.return_leg_earning)).toBeCloseTo(30, 2);
      expect(pendingReturn?.created_at).toBe(declaredCase?.declared_at);

      const postDeclareFacts = await getFacts(orderId);
      expect(postDeclareFacts).toHaveLength(1);
      expect(postDeclareFacts[0]).toMatchObject({
        source_kind: 'cancelled_after_pickup',
        base_pay: 40,
        return_pay: 0,
        peak_pay: 0,
      });
      expect(Number(postDeclareFacts[0].amount)).toBe(40);

      // 5. Rider sees the pending return with customer phone still scoped.
      await riderPage.reload();
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();
      await dismissBroadcast(riderPage);
      await expect(
        riderPage.getByText('Return to restaurant', { exact: true }),
      ).toBeVisible({ timeout: 30_000 });
      await expect(riderPage.locator(`[data-testid="return-phone-${orderId}"]`)).toContainText(phone);
      await expect(riderPage.locator(`[data-testid="rider-case-status-${orderId}"]`)).toHaveText(
        /declared/i,
      );
      await expect(
        riderPage.locator(`[data-testid="rider-case-evidence-link-${orderId}"]`),
      ).toBeVisible();
      await expect(riderPage.locator(`[data-testid="rider-case-attempts-${orderId}"]`)).toHaveText(
        '2',
      );

      // 6. Owner cancelled list shows the rider-reported source, review timeline,
      // evidence link, financial outcome, dispute controls and handback code.
      ownerContext = await newAdminContext(browser);
      const ownerPage = await ownerContext.newPage();
      await ownerPage.goto(
        `/admin/orders?view=cancelled&cancelled_q=${encodeURIComponent(customerName)}`,
      );
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();
      await expect(ownerPage.getByRole('tab', { name: 'Cancelled', exact: true })).toHaveAttribute(
        'aria-selected',
        'true',
      );

      const card = ownerPage.locator(
        `[data-testid="cancelled-order-card"][data-order-id="${orderId}"]`,
      );
      await expect(card).toBeVisible({ timeout: 30_000 });
      await expect(card).toHaveAttribute('data-case', '1');
      await expect(card).toContainText('Customer unavailable (rider-reported)');
      await expect(card).toContainText('Customer unavailable after arrival');
      await expect(card).toContainText(customerName);
      await expect(card).toContainText(phone);

      const review = card.locator('[data-testid="customer-unavailable-case-panel"]');
      await expect(review).toBeVisible();
      await expect(card.getByTestId('cu-case-status')).toContainText('declared');
      for (const key of [
        'arrival',
        'call_attempt_1',
        'call_attempt_2',
        'wait_started',
        'wait_expired',
        'evidence_uploaded',
        'declared',
      ]) {
        await expect(card.getByTestId(`cu-timeline-${key}`)).toBeVisible();
      }
      await expect(card.getByTestId('cu-attempt-count')).toHaveText('2');
      await expect(card.getByTestId('cu-attempt-times')).toContainText('Attempt 1');
      await expect(card.getByTestId('cu-attempt-times')).toContainText('Attempt 2');
      await expect(card.getByTestId('cu-alert-status')).toContainText(/Sent|Queued|Not sent/);
      await expect(card.getByTestId('cu-wait-start')).not.toHaveText('—');
      await expect(card.getByTestId('cu-wait-expires')).not.toHaveText('—');
      await expect(card.getByTestId('cu-declared-at')).not.toHaveText('—');

      const evidenceLink = card.getByTestId('cu-evidence-link');
      await expect(evidenceLink).toBeVisible();
      const signedUrl = await evidenceLink.getAttribute('href');
      expect(signedUrl).toBeTruthy();
      expect(signedUrl).toContain('customer-unavailable');
      const evidenceResponse = await ownerPage.request.get(signedUrl!);
      expect(evidenceResponse.ok()).toBe(true);
      expect(evidenceResponse.headers()['content-type']).toContain('image/jpeg');
      expect((await evidenceResponse.body()).byteLength).toBeGreaterThan(0);

      await expect(card.getByTestId('cu-total-amount')).toHaveText('₹500');
      await expect(card.getByTestId('cu-refund-amount')).toHaveText('₹440');
      await expect(card.getByTestId('cu-payment-status')).toContainText('online');
      await expect(card.getByTestId('cu-payment-status')).toContainText('requires_refund');
      await expect(card.getByTestId('cu-rider-payout')).toHaveText('₹40 (₹40 / ₹0 / ₹0)');
      await expect(card.getByTestId('cu-return-outcome')).toHaveText(
        'pending · return pay ₹30',
      );
      await expect(card.getByTestId('cancelled-refund-label')).toHaveText('REFUND');
      await expect(card.getByTestId('cancelled-refund-state')).toHaveText('QUEUED');
      await expect(card.getByTestId('cancelled-refund-amount')).toHaveText('(₹440)');

      await expect(card.getByTestId('cu-dispute-status')).toHaveText(/none/i);
      await card.getByTestId('cu-dispute-open-btn').click();
      await expect(card.getByTestId('cu-dispute-status')).toHaveText(/open/i);
      await expect
        .poll(async () => (await getCaseRow(orderId))?.dispute_status, { timeout: 15_000 })
        .toBe('open');
      await expect
        .poll(async () => (await getCaseRow(orderId))?.dispute_opened_at, { timeout: 15_000 })
        .toBeTruthy();
      await card.getByTestId('cu-dispute-close-btn').click();
      await expect(card.getByTestId('cu-dispute-status')).toHaveText(/closed/i);
      await expect
        .poll(async () => (await getCaseRow(orderId))?.dispute_status, { timeout: 15_000 })
        .toBe('closed');
      const closedDispute = await getCaseRow(orderId);
      expect(closedDispute?.dispute_opened_at).toBeTruthy();
      expect(closedDispute?.dispute_closed_at).toBeTruthy();

      const otpEl = card.locator('[data-testid="return-otp-code"]');
      await expect(otpEl).toHaveText(/^\d{4,10}$/, { timeout: 30_000 });
      const otp = ((await otpEl.textContent()) ?? '').trim();
      expect(otp).toMatch(/^\d{4,10}$/);

      // 7. Rider verifies the handback with the owner code; the return leg is
      // credited once and the card resolves to returned.
      const otpInput = riderPage.locator(`[data-testid="return-otp-input-${orderId}"]`);
      await expect(otpInput).toBeVisible();
      await otpInput.fill(otp);
      await riderPage.locator(`[data-testid="return-otp-submit-${orderId}"]`).click();
      await expect
        .poll(async () => (await getReturnRow(orderId))?.status, { timeout: 30_000 })
        .toBe('returned');

      const returned = await getReturnRow(orderId);
      expect(returned?.confirmed_by).toBe('rider');
      expect(returned?.confirmed_at).toBeTruthy();
      expect(returned?.handed_back_at).toBeTruthy();
      expect(Number(returned?.return_leg_earning)).toBeCloseTo(30, 2);

      const finishedFacts = await getFacts(orderId);
      expect(finishedFacts).toHaveLength(2);
      expect(finishedFacts.map((fact) => fact.source_kind).sort()).toEqual([
        'cancelled_after_pickup',
        'return_leg',
      ]);
      const returnLegFact = finishedFacts.find((fact) => fact.source_kind === 'return_leg');
      expect(Number(returnLegFact?.amount)).toBe(30);
      expect(returnLegFact?.base_pay).toBeNull();
      expect(Number(returnLegFact?.return_pay)).toBe(30);
      expect(returnLegFact?.peak_pay).toBeNull();

      await riderPage.reload();
      await expect(riderPage.getByText('Terminal', { exact: true })).toBeVisible();
      await dismissBroadcast(riderPage);
      await expect(riderPage.locator(`[data-testid="return-order-id-${orderId}"]`)).toHaveCount(0);

      await ownerPage.reload();
      await expect(ownerPage.getByText('Owner Dashboard')).toBeVisible();
      const resolvedCard = ownerPage.locator(
        `[data-testid="cancelled-order-card"][data-order-id="${orderId}"]`,
      );
      await expect(resolvedCard).toHaveAttribute('data-case', '2', { timeout: 20_000 });
      await expect(resolvedCard.getByTestId('cu-return-outcome')).toContainText('returned');
      await expect(resolvedCard.getByTestId('cu-dispute-status')).toHaveText(/closed/i);
    } finally {
      await ownerContext?.close().catch(() => {});
      await riderContext?.close().catch(() => {});
      await supabase
        .from('restaurant_settings')
        .update({ cancellation_fee: originalFee })
        .eq('id', 1)
        .then(() => undefined, () => undefined);
      await supabase
        .from('app_settings')
        .update({
          rider_base_flat_upto_2_km: originalBaseFlat,
          rider_base_per_km_above_2: originalBasePerKm,
        })
        .eq('id', 'global')
        .then(() => undefined, () => undefined);
    }
  });
});

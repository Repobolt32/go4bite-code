import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const whatsappMocks = vi.hoisted(() => ({
  sendWhatsAppTemplate: vi.fn(),
}));

vi.mock('@/lib/whatsapp', async () => {
  const actual = await vi.importActual<typeof import('@/lib/whatsapp')>('@/lib/whatsapp');
  return { ...actual, sendWhatsAppTemplate: whatsappMocks.sendWhatsAppTemplate };
});

import {
  recordCustomerArrival,
  recordCustomerCallAttempt,
  startCustomerUnavailableWait,
} from '@/app/actions/customerUnavailableActions';
import { markOrderAsDeliveredRider } from '@/app/actions/riderActions.server';
import { cancelOrder } from '@/app/actions/orderActions';
import { updateOrderStatus } from '@/app/actions/adminActions';
import { getOrderTrackingData } from '@/app/actions/trackActions';
import {
  getRiderActiveOrders,
  getRiderDashboardData,
  getRiderPendingReturns,
} from '@/app/actions/riderActions.server';
import { runWhatsAppOutbox } from '@/lib/whatsappOutbox';
import { resetRateLimits } from '@/lib/rateLimit';
import { getRestoCoordinates } from '@/lib/validation';
import { mintAdminToken, mintRiderToken, signCustomerSession } from '../support/auth';
import { acquireStorefrontBaseline } from '../support/baseline';
import { integrationRequest } from '../support/requestContext';
import {
  createRider,
  deleteCustomerByPhones,
  deleteOrder,
  deleteRider,
  getOrder,
  resolveRestaurantId,
  seedBatch,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';
import {
  elapseWait,
  getAttempts,
  getCaseByOrder,
  getOutboxAlert,
  pastIso,
  patchOrder,
  patchRider,
  removeStorageObjectsForOrders,
  setRiderAt,
} from './helpers';

const TAG = `IT-CU-AW-${uniqueSuffix()}`;
const REST = getRestoCoordinates();
const DEST = { lat: REST.lat + 0.002, lng: REST.lng };

let restoreBaseline: () => Promise<void>;
const createdOrderIds: string[] = [];
const createdBatchIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

async function newRider(location = DEST) {
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('86'),
    isOnline: true,
    currentLocation: location,
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function newOrder(
  riderId: string | null,
  overrides: Partial<SeedOrderInput> = {},
): Promise<{ id: string; phone: string }> {
  const phone = uniquePhone('79');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'out_for_delivery',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    totalAmount: 240,
    deliveryFee: 40,
    distanceKm: 3,
    durationSeconds: 900,
    lat: DEST.lat,
    lng: DEST.lng,
    riderId,
    riderEarning: 40,
    riderBasePay: 40,
    riderReturnPay: 0,
    riderPeakPay: 0,
    pickupOtpVerifiedAt: new Date().toISOString(),
    whatsappOptIn: false,
    createdAt: pastIso(20),
    ...overrides,
  });
  createdOrderIds.push(id);
  return { id, phone };
}

async function prepareWait(orderId: string, riderId: string, token: string): Promise<string> {
  const arrival = await recordCustomerArrival(token, orderId, riderId);
  expect(arrival.success, arrival.success ? '' : arrival.error).toBe(true);
  const call = await recordCustomerCallAttempt(token, orderId, riderId);
  expect(call.success, call.success ? '' : call.error).toBe(true);
  const start = await startCustomerUnavailableWait(token, orderId, riderId);
  expect(start.success, start.success ? '' : start.error).toBe(true);
  return start.data?.caseId ?? '';
}

function configureWhatsApp(alertTemplate = 'customer_unavailable_alert'): void {
  vi.stubEnv('WHATSAPP_ENABLED', 'true');
  vi.stubEnv('WHATSAPP_PHONE_NUMBER_ID', '123456789');
  vi.stubEnv('WHATSAPP_ACCESS_TOKEN', 'test-token');
  vi.stubEnv('WHATSAPP_TEMPLATE_NAME', 'order_confirmation');
  vi.stubEnv('WHATSAPP_TEMPLATE_LANG', 'en');
  vi.stubEnv('WHATSAPP_CUSTOMER_UNAVAILABLE_TEMPLATE_NAME', alertTemplate);
  vi.stubEnv('WHATSAPP_CUSTOMER_UNAVAILABLE_TEMPLATE_LANG', '');
  vi.stubEnv('NEXT_PUBLIC_RESTO_APP_URL', '');
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

describe('customer unavailable #237/#238 against hosted DB', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
  }, 60_000);

  afterEach(async () => {
    integrationRequest.reset();
    resetRateLimits();
    vi.unstubAllEnvs();
    whatsappMocks.sendWhatsAppTemplate.mockReset();
    await removeStorageObjectsForOrders(createdOrderIds);
    for (const id of createdOrderIds.splice(0)) {
      await deleteOrder(id);
    }
    for (const phone of phones.splice(0)) {
      await deleteCustomerByPhones([phone]);
    }
    for (const riderId of createdRiderIds.splice(0)) {
      await deleteRider(riderId);
    }
  });

  afterAll(async () => {
    await restoreBaseline?.();
  }, 60_000);

  describe('#237 arrival and call attempts', () => {
    it('validates assignment, pickup, status, DB-clock freshness and 200m tolerance; arrival is idempotent and never delivers', async () => {
      const rider = await newRider();
      const other = await newRider();
      const token = await mintRiderToken(rider);
      const otherToken = await mintRiderToken(other);
      const { id: orderId } = await newOrder(rider.id);

      const unauth = await recordCustomerArrival('', orderId, rider.id);
      expect(unauth.success).toBe(false);
      const tokenMismatch = await recordCustomerArrival(otherToken, orderId, rider.id);
      expect(tokenMismatch.success).toBe(false);
      const wrongRider = await recordCustomerArrival(otherToken, orderId, other.id);
      expect(wrongRider.success).toBe(false);
      expect(wrongRider.reason).toBe('not_assigned');

      // Stale fix (>60s by DB clock)
      await setRiderAt(rider.id, DEST.lat, DEST.lng, 120);
      const stale = await recordCustomerArrival(token, orderId, rider.id);
      expect(stale.success).toBe(false);
      expect(stale.reason).toBe('stale_location');
      expect((await getOrder(orderId)).customer_arrival_at ?? null).toBeNull();

      // Fresh fix outside the 200m tolerance (~1.1km)
      await setRiderAt(rider.id, DEST.lat + 0.01, DEST.lng, 0);
      const far = await recordCustomerArrival(token, orderId, rider.id);
      expect(far.success).toBe(false);
      expect(far.reason).toBe('outside_tolerance');

      // Fresh fix inside tolerance succeeds and stores time/position
      await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
      const arrived = await recordCustomerArrival(token, orderId, rider.id);
      expect(arrived.success, arrived.success ? '' : arrived.error).toBe(true);
      expect(arrived.data?.arrivalLat).toBeCloseTo(DEST.lat, 5);
      expect(arrived.data?.arrivalLng).toBeCloseTo(DEST.lng, 5);
      expect(arrived.data?.arrivalAt).toBeTruthy();
      const row = await getOrder(orderId);
      expect(row.order_status).toBe('out_for_delivery');
      expect(row.delivered_at).toBeNull();
      expect(Number(row.customer_arrival_lat)).toBeCloseTo(DEST.lat, 5);
      expect(Number(row.customer_arrival_lng)).toBeCloseTo(DEST.lng, 5);
      const firstArrivalAt = row.customer_arrival_at;

      // Repeat is safe: even with a stale/far fix it returns the recorded arrival unchanged
      await setRiderAt(rider.id, DEST.lat + 1, DEST.lng + 1, 300);
      const repeat = await recordCustomerArrival(token, orderId, rider.id);
      expect(repeat.success).toBe(true);
      expect(repeat.data?.arrivalAt).toBe(firstArrivalAt);
      expect((await getOrder(orderId)).customer_arrival_at).toBe(firstArrivalAt);

      // Wrong status refused (separate rider to respect the active-order cap)
      const rider2 = await newRider();
      const token2 = await mintRiderToken(rider2);
      const { id: readyOrder } = await newOrder(rider2.id, { orderStatus: 'ready' });
      const statusErr = await recordCustomerArrival(token2, readyOrder, rider2.id);
      expect(statusErr.reason).toBe('not_out_for_delivery');
    });

    it('records each call attempt with order, rider, DB timestamp and sequence; wrong rider is refused', async () => {
      const rider = await newRider();
      const other = await newRider();
      const token = await mintRiderToken(rider);
      const otherToken = await mintRiderToken(other);
      const { id: orderId } = await newOrder(rider.id);

      const otherAttempt = await recordCustomerCallAttempt(otherToken, orderId, other.id);
      expect(otherAttempt.success).toBe(false);
      expect(otherAttempt.reason).toBe('not_assigned');

      const first = await recordCustomerCallAttempt(token, orderId, rider.id);
      expect(first.success, first.success ? '' : first.error).toBe(true);
      expect(first.data?.sequence).toBe(1);
      expect(first.data?.attemptCount).toBe(1);
      const second = await recordCustomerCallAttempt(token, orderId, rider.id);
      expect(second.success).toBe(true);
      expect(second.data?.sequence).toBe(2);
      expect(second.data?.attemptCount).toBe(2);

      const attempts = await getAttempts(orderId);
      expect(attempts).toHaveLength(2);
      expect(attempts[0]).toMatchObject({ order_id: orderId, rider_id: rider.id, sequence: 1 });
      expect(attempts[1]).toMatchObject({ order_id: orderId, rider_id: rider.id, sequence: 2 });
      expect(Date.parse(String(attempts[1].attempted_at))).toBeGreaterThanOrEqual(
        Date.parse(String(attempts[0].attempted_at)),
      );
      // A call attempt is not a declaration or case.
      expect(await getCaseByOrder(orderId)).toBeNull();
      expect((await getOrder(orderId)).order_status).toBe('out_for_delivery');
    });
  });

  describe('#237 customer phone scoping', () => {
    it('exposes customer phone only on the assigned rider active delivery and pending return until closure', async () => {
      const rider = await newRider();
      const other = await newRider();
      const token = await mintRiderToken(rider);
      const otherToken = await mintRiderToken(other);
      const { id: orderId, phone } = await newOrder(rider.id);

      const dash = await getRiderDashboardData(token, rider.id);
      expect(dash.success).toBe(true);
      const active = (dash.activeOrders ?? []).find((o) => o.id === orderId) as
        | Record<string, unknown>
        | undefined;
      expect(active?.customer_phone).toBe(phone);

      // Other rider / unauthenticated see nothing
      const otherDash = await getRiderDashboardData(otherToken, other.id);
      expect(otherDash.activeOrders ?? []).toEqual([]);
      const otherActive = await getRiderActiveOrders(rider.id, otherToken);
      expect(otherActive.data).toEqual([]);
      const unauth = await getRiderActiveOrders(rider.id);
      expect(unauth.data).toEqual([]);

      // Active but pre-pickup verification: phone is omitted
      const preRider = await newRider();
      const preToken = await mintRiderToken(preRider);
      const { id: prePickupId } = await newOrder(preRider.id, {
        orderStatus: 'ready',
      });
      const preDash = await getRiderDashboardData(preToken, preRider.id);
      const pre = (preDash.activeOrders ?? []).find((o) => o.id === prePickupId) as
        | Record<string, unknown>
        | undefined;
      expect(pre).toBeTruthy();
      expect('customer_phone' in (pre ?? {})).toBe(false);

      // Cancelled with pending return: phone retained on the pending return surface only
      const { id: cancelledId, phone: cancelledPhone } = await newOrder(rider.id);
      await patchOrder(cancelledId, {
        order_status: 'cancelled',
        cancelled_by: 'customer',
        cancellation_stage: 3,
        cancel_reason: 'Customer unavailable at door',
        delivered_at: null,
      });
      const { error: retErr } = await supabaseAdmin.from('order_returns').insert({
        order_id: cancelledId,
        rider_id: rider.id,
        restaurant_id: await resolveRestaurantId(),
        status: 'pending',
        return_leg_earning: 0,
      });
      expect(retErr).toBeNull();

      const pending = await getRiderPendingReturns(token);
      const ret = pending.find((r) => r.orderId === cancelledId);
      expect(ret?.customerPhone).toBe(cancelledPhone);

      // Cancelled order is not an active order and carries no phone on the active surface
      const postCancelDash = await getRiderDashboardData(token, rider.id);
      const cancelledActive = (postCancelDash.activeOrders ?? []).find((o) => o.id === cancelledId);
      expect(cancelledActive).toBeUndefined();

      // Closing the return removes the pending-return phone exposure
      const { error: closeErr } = await supabaseAdmin
        .from('order_returns')
        .update({
          status: 'returned',
          confirmed_by: 'rider',
          confirmed_at: new Date().toISOString(),
          handed_back_at: new Date().toISOString(),
        })
        .eq('order_id', cancelledId);
      expect(closeErr).toBeNull();
      const afterClose = await getRiderPendingReturns(token);
      expect(afterClose.find((r) => r.orderId === cancelledId)).toBeUndefined();
    });
  });

  describe('#237 delivery DB-clock location proof', () => {
    it('accepts a fresh in-tolerance delivery and refuses stale or far locations even at the RPC authority', async () => {
      const rider = await newRider();
      const token = await mintRiderToken(rider);

      // Fresh in-tolerance delivery succeeds through the rider action
      const { id: order1 } = await newOrder(rider.id);
      await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
      const delivered = await markOrderAsDeliveredRider(token, order1, rider.id);
      expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
      const row1 = await getOrder(order1);
      expect(row1.order_status).toBe('delivered');
      expect(row1.delivered_at).toBeTruthy();

      // Stale fix: SQL deliver_order itself refuses on the DB clock
      const { id: order2 } = await newOrder(rider.id);
      await patchRider(rider.id, {
        current_location: { lat: DEST.lat, lng: DEST.lng },
        location_updated_at: new Date(Date.now() - 120_000).toISOString(),
      });
      const staleRpc = await supabaseAdmin.rpc('deliver_order', {
        p_order_id: order2,
        p_rider_id: rider.id,
        p_rider_earning: 40,
      });
      expect(staleRpc.error?.message).toContain('delivery proof missing');

      // Fresh but outside 200m: SQL deliver_order refuses
      await setRiderAt(rider.id, DEST.lat + 0.01, DEST.lng, 0);
      const farRpc = await supabaseAdmin.rpc('deliver_order', {
        p_order_id: order2,
        p_rider_id: rider.id,
        p_rider_earning: 40,
      });
      expect(farRpc.error?.message).toContain('delivery proof missing');
      expect((await getOrder(order2)).order_status).toBe('out_for_delivery');

      // Fresh in-tolerance direct RPC succeeds
      await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
      const okRpc = await supabaseAdmin.rpc('deliver_order', {
        p_order_id: order2,
        p_rider_id: rider.id,
        p_rider_earning: 40,
      });
      expect(okRpc.error).toBeNull();
      expect((await getOrder(order2)).order_status).toBe('delivered');
    });
  });

  describe('#238 wait start and urgent alert', () => {
    it('refuses invalid starts without creating a case and creates exactly one 7-minute case from DB clock', async () => {
      const rider = await newRider();
      const other = await newRider();
      const token = await mintRiderToken(rider);
      const otherToken = await mintRiderToken(other);
      const { id: orderId } = await newOrder(rider.id);

      // No arrival and no attempts
      const noArrival = await startCustomerUnavailableWait(token, orderId, rider.id);
      expect(noArrival.success).toBe(false);
      expect(noArrival.reason).toBe('arrival_required');

      // Attempt but still no arrival
      await recordCustomerCallAttempt(token, orderId, rider.id);
      const stillNoArrival = await startCustomerUnavailableWait(token, orderId, rider.id);
      expect(stillNoArrival.reason).toBe('arrival_required');

      // Arrival but no attempt on a separate rider/order
      const riderB = await newRider();
      const tokenB = await mintRiderToken(riderB);
      const { id: orderNoAttempt } = await newOrder(riderB.id);
      await setRiderAt(riderB.id, DEST.lat, DEST.lng, 0);
      await recordCustomerArrival(tokenB, orderNoAttempt, riderB.id);
      const noAttempt = await startCustomerUnavailableWait(tokenB, orderNoAttempt, riderB.id);
      expect(noAttempt.success).toBe(false);
      expect(noAttempt.reason).toBe('attempt_required');

      // Wrong rider, token mismatch and wrong status are refused
      const wrongRider = await startCustomerUnavailableWait(otherToken, orderNoAttempt, other.id);
      expect(wrongRider.success).toBe(false);
      const tokenMismatch = await startCustomerUnavailableWait(otherToken, orderNoAttempt, riderB.id);
      expect(tokenMismatch.success).toBe(false);
      expect(await getCaseByOrder(orderNoAttempt)).toBeNull();

      const riderC = await newRider();
      const tokenC = await mintRiderToken(riderC);
      const { id: readyId } = await newOrder(riderC.id, { orderStatus: 'ready' });
      await syncArrivalAndAttempt(readyId, riderC.id);
      const wrongStatus = await startCustomerUnavailableWait(tokenC, readyId, riderC.id);
      expect(wrongStatus.reason).toBe('not_out_for_delivery');

      // Valid start: one case, DB-clock 7m expiry, pending alert row
      await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
      const arrivedValid = await recordCustomerArrival(token, orderId, rider.id);
      expect(arrivedValid.success, arrivedValid.success ? '' : arrivedValid.error).toBe(true);
      const valid = await startCustomerUnavailableWait(token, orderId, rider.id);
      expect(valid.success, valid.success ? '' : valid.error).toBe(true);
      expect(valid.data?.existing).toBe(false);
      const caseRow = await getCaseByOrder(orderId);
      expect(caseRow).toBeTruthy();
      expect(caseRow?.status).toBe('active');
      expect(caseRow?.outcome).toBeNull();
      expect(Date.parse(String(valid.data?.waitExpiresAt)) - Date.parse(String(valid.data?.waitStartedAt))).toBe(
        7 * 60_000,
      );
      expect(Date.parse(String(caseRow?.wait_expires_at)) - Date.parse(String(caseRow?.wait_started_at))).toBe(
        7 * 60_000,
      );
      const alert = await getOutboxAlert(orderId);
      expect(alert?.status).toBe('pending');
      expect(alert?.event_type).toBe('customer_unavailable_alert');
      expect(alert?.attempts).toBe(0);

      // Repeat returns the same case and never restarts/extends the wait
      const repeat = await startCustomerUnavailableWait(token, orderId, rider.id);
      expect(repeat.success).toBe(true);
      expect(repeat.data?.existing).toBe(true);
      expect(repeat.data?.caseId).toBe(valid.data?.caseId);
      expect(repeat.data?.waitStartedAt).toBe(valid.data?.waitStartedAt);
      expect(repeat.data?.waitExpiresAt).toBe(valid.data?.waitExpiresAt);
      const casesCount = await supabaseAdmin
        .from('customer_unavailable_cases')
        .select('id', { count: 'exact', head: true })
        .eq('order_id', orderId);
      expect(casesCount.count).toBe(1);
      const outboxRows = await supabaseAdmin
        .from('whatsapp_outbox')
        .select('id')
        .eq('order_id', orderId)
        .eq('event_type', 'customer_unavailable_alert');
      expect((outboxRows.data ?? []).length).toBe(1);

      // A late attempt after wait start is recorded without changing timers
      await elapseWait(orderId, 2);
      const shifted = await getCaseByOrder(orderId);
      const late = await recordCustomerCallAttempt(token, orderId, rider.id);
      expect(late.success).toBe(true);
      expect(late.data?.sequence).toBe(2);
      const afterLate = await getCaseByOrder(orderId);
      expect(afterLate?.wait_started_at).toBe(shifted?.wait_started_at);
      expect(afterLate?.wait_expires_at).toBe(shifted?.wait_expires_at);
    });

    it('dispatches the urgent alert with its own template config and records sent provider reference and failure/retry outcomes', async () => {
      // Sent outcome
      const sentRider = await newRider();
      const sentToken = await mintRiderToken(sentRider);
      const { id: sentOrder } = await newOrder(sentRider.id);
      await setRiderAt(sentRider.id, DEST.lat, DEST.lng, 0);
      await prepareWait(sentOrder, sentRider.id, sentToken);
      await patchOrder(sentOrder, { whatsapp_opt_in: true });
      configureWhatsApp('customer_unavailable_alert');
      whatsappMocks.sendWhatsAppTemplate.mockResolvedValue({
        status: 'sent',
        messageId: 'wamid.TEST_ALERT_1',
      });
      const summary = await runWhatsAppOutbox(10);
      expect(summary).toMatchObject({ sent: 1 });
      const sentRow = await getOutboxAlert(sentOrder);
      expect(sentRow?.status).toBe('sent');
      expect(sentRow?.provider_message_id).toBe('wamid.TEST_ALERT_1');
      expect(sentRow?.sent_at).toBeTruthy();
      expect(sentRow?.attempts).toBeGreaterThanOrEqual(1);
      expect(whatsappMocks.sendWhatsAppTemplate).toHaveBeenCalledWith(
        expect.objectContaining({
          templateName: 'customer_unavailable_alert',
          templateLang: 'en',
        }),
      );
      const sentDash = await getRiderDashboardData(sentToken, sentRider.id);
      const sentActive = (sentDash.activeOrders ?? []).find((o) => o.id === sentOrder) as
        | Record<string, unknown>
        | undefined;
      expect((sentActive?.customer_unavailable_case as { alert_state?: string } | undefined)?.alert_state).toBe(
        'sent',
      );

      // Missing alert template fails closed (no send), rider sees alert-not-sent; wait stays active and delivery remains available
      const failedRider = await newRider();
      const failedToken = await mintRiderToken(failedRider);
      const { id: noTemplateOrder } = await newOrder(failedRider.id);
      await setRiderAt(failedRider.id, DEST.lat, DEST.lng, 0);
      await prepareWait(noTemplateOrder, failedRider.id, failedToken);
      await patchOrder(noTemplateOrder, { whatsapp_opt_in: true });
      configureWhatsApp('');
      whatsappMocks.sendWhatsAppTemplate.mockClear();
      await runWhatsAppOutbox(10);
      expect(whatsappMocks.sendWhatsAppTemplate).not.toHaveBeenCalled();
      const failedRow = await getOutboxAlert(noTemplateOrder);
      expect(failedRow?.status).toBe('failed');
      expect(failedRow?.last_error).toContain('WHATSAPP_CUSTOMER_UNAVAILABLE_TEMPLATE_NAME');
      const failedDash = await getRiderDashboardData(failedToken, failedRider.id);
      const failedActive = (failedDash.activeOrders ?? []).find((o) => o.id === noTemplateOrder) as
        | Record<string, unknown>
        | undefined;
      expect(
        (failedActive?.customer_unavailable_case as { alert_state?: string } | undefined)?.alert_state,
      ).toBe('not_sent');
      expect((await getCaseByOrder(noTemplateOrder))?.status).toBe('active');

      // Delivery remains available while the wait is active (and alert failed)
      await setRiderAt(failedRider.id, DEST.lat, DEST.lng, 0);
      const delivered = await markOrderAsDeliveredRider(failedToken, noTemplateOrder, failedRider.id);
      expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
      const closed = await getCaseByOrder(noTemplateOrder);
      expect(closed?.status).toBe('resolved');
      expect(closed?.outcome).toBe('delivered');
      expect(closed?.declared_at).toBeNull();

      // Consent withdrawn: the outbox skips without sending
      const consentRider = await newRider();
      const consentToken = await mintRiderToken(consentRider);
      const { id: noConsentOrder } = await newOrder(consentRider.id);
      await setRiderAt(consentRider.id, DEST.lat, DEST.lng, 0);
      await prepareWait(noConsentOrder, consentRider.id, consentToken);
      configureWhatsApp('customer_unavailable_alert');
      whatsappMocks.sendWhatsAppTemplate.mockClear();
      await runWhatsAppOutbox(10);
      expect(whatsappMocks.sendWhatsAppTemplate).not.toHaveBeenCalled();
      const skippedRow = await getOutboxAlert(noConsentOrder);
      expect(skippedRow?.status).toBe('skipped');
      expect(skippedRow?.last_error).toContain('Consent withdrawn');

      // Retryable provider failure records pending/retry state
      const retryRider = await newRider();
      const retryToken = await mintRiderToken(retryRider);
      const { id: retryOrder } = await newOrder(retryRider.id);
      await setRiderAt(retryRider.id, DEST.lat, DEST.lng, 0);
      await prepareWait(retryOrder, retryRider.id, retryToken);
      await patchOrder(retryOrder, { whatsapp_opt_in: true });
      configureWhatsApp('customer_unavailable_alert');
      whatsappMocks.sendWhatsAppTemplate.mockResolvedValue({ status: 'retryable', error: 'timeout' });
      await runWhatsAppOutbox(10);
      const retryRow = await getOutboxAlert(retryOrder);
      expect(retryRow?.status).toBe('pending');
      expect(retryRow?.last_error).toBe('timeout');
      expect(retryRow?.next_attempt_at).toBeTruthy();
      expect(retryRow?.attempts).toBe(1);

      // To attempt the retry now, move next_attempt_at to the past, then get a terminal failure
      await supabaseAdmin
        .from('whatsapp_outbox')
        .update({ next_attempt_at: pastIso(1) })
        .eq('id', retryRow!.id);
      whatsappMocks.sendWhatsAppTemplate.mockResolvedValue({ status: 'terminal', error: 'bad template' });
      await runWhatsAppOutbox(10);
      const terminalRow = await getOutboxAlert(retryOrder);
      expect(terminalRow?.status).toBe('failed');
      expect(terminalRow?.last_error).toBe('bad template');
      expect(terminalRow?.attempts).toBe(2);
    });

    it('auto-closes active cases on delivery, customer cancellation and admin cancellation, and refuses later declaration', async () => {
      const rider = await newRider();
      const token = await mintRiderToken(rider);

      // Delivery closes as resolved/delivered
      const { id: deliveredId } = await newOrder(rider.id);
      await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
      await prepareWait(deliveredId, rider.id, token);
      await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
      const delivered = await markOrderAsDeliveredRider(token, deliveredId, rider.id);
      expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
      const deliveredCase = await getCaseByOrder(deliveredId);
      expect(deliveredCase?.status).toBe('resolved');
      expect(deliveredCase?.outcome).toBe('delivered');
      expect(deliveredCase?.resolved_at).toBeTruthy();
      expect(deliveredCase?.declared_at).toBeNull();

      // Customer cancellation closes as resolved/cancelled
      const { id: customerCancelId, phone } = await newOrder(rider.id);
      await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
      await prepareWait(customerCancelId, rider.id, token);
      integrationRequest.setCookie(
        'customer_session',
        await signCustomerSession(phone, [customerCancelId], true),
      );
      const cancelRes = await cancelOrder(customerCancelId, 'Customer cancelled');
      expect(cancelRes.success, cancelRes.success ? '' : cancelRes.error).toBe(true);
      const customerCase = await getCaseByOrder(customerCancelId);
      expect(customerCase?.status).toBe('resolved');
      expect(customerCase?.outcome).toBe('cancelled');
      expect(customerCase?.declared_at).toBeNull();

      // Admin cancellation closes as resolved/cancelled
      const { id: adminCancelId } = await newOrder(rider.id);
      await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
      await prepareWait(adminCancelId, rider.id, token);
      await signInAdmin();
      const adminCancel = await updateOrderStatus(adminCancelId, 'cancelled', 'Admin cancelled');
      expect(adminCancel.success, adminCancel.success ? '' : adminCancel.error).toBe(true);
      const adminCase = await getCaseByOrder(adminCancelId);
      expect(adminCase?.status).toBe('resolved');
      expect(adminCase?.outcome).toBe('cancelled');
      expect(adminCase?.declared_at).toBeNull();

      // Later declaration attempts are refused on resolved/closed cases
      const afterDelivered = await startCustomerUnavailableWait(token, deliveredId, rider.id);
      expect(afterDelivered.success).toBe(false);
    });

    it('shows active-wait warning on tracking data and clears it after terminal outcome without a receipt claim', async () => {
      const rider = await newRider();
      const token = await mintRiderToken(rider);
      const { id: orderId, phone } = await newOrder(rider.id);
      await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
      const start = await startCustomerUnavailableWait(token, orderId, rider.id);
      expect(start.success).toBe(false); // no arrival/attempt yet
      await prepareWait(orderId, rider.id, token);
      integrationRequest.setCookie(
        'customer_session',
        await signCustomerSession(phone, [orderId], true),
      );
      const activeTracking = await getOrderTrackingData(orderId);
      expect(activeTracking.success).toBe(true);
      if (!activeTracking.success) return;
      expect(activeTracking.data.customerUnavailable).toMatchObject({
        status: 'active',
        waitActive: true,
        outcome: null,
        alertState: 'queued',
      });
      expect(activeTracking.data.customerUnavailable?.waitExpiresAt).toBeTruthy();

      await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
      const delivered = await markOrderAsDeliveredRider(token, orderId, rider.id);
      expect(delivered.success).toBe(true);
      const doneTracking = await getOrderTrackingData(orderId);
      expect(doneTracking.success).toBe(true);
      if (!doneTracking.success) return;
      expect(doneTracking.data.customerUnavailable).toMatchObject({
        status: 'resolved',
        waitActive: false,
        outcome: 'delivered',
      });
    });
  });
});

async function syncArrivalAndAttempt(orderId: string, riderId: string): Promise<void> {
  // Seed arrival and call attempt directly so the RPC can be reached on
  // intentionally invalid order rows (status/pickup) for refusal mapping.
  await patchOrder(orderId, {
    customer_arrival_at: new Date().toISOString(),
    customer_arrival_lat: DEST.lat,
    customer_arrival_lng: DEST.lng,
  });
  await supabaseAdmin.from('customer_unavailable_call_attempts').insert({
    order_id: orderId,
    rider_id: riderId,
    sequence: 1,
    attempted_at: new Date().toISOString(),
  });
}

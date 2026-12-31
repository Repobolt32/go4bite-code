import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const razorpayMocks = vi.hoisted(() => ({
  getRazorpayClient: vi.fn(),
}));

vi.mock('@/lib/razorpay', () => ({
  getRazorpayClient: razorpayMocks.getRazorpayClient,
}));

vi.mock('@/lib/license', () => ({
  getLicenseState: vi.fn(async () => 'active'),
}));

vi.mock('@/lib/riderPush', () => ({
  notifyRidersOfOrder: vi.fn(async () => undefined),
  scheduleRiderOrderPush: vi.fn(),
  notifyRiderOfHoldOffer: vi.fn(async () => true),
}));

vi.mock('@/lib/distanceRoutes', () => ({
  getGoogleMapsRouteData: vi.fn(async () => ({
    distanceKm: 2.2,
    durationSeconds: 420,
    polyline: null,
  })),
  getGoogleMapsTripRouteData: vi.fn(async () => ({
    distanceKm: 2.8,
    durationSeconds: 540,
    polyline: null,
  })),
  getGoogleMapsRouteMatrixData: vi.fn(async () => null),
  getGoogleMapsRouteDataForAddress: vi.fn(async () => ({
    distanceKm: 2.2,
    durationSeconds: 420,
    polyline: null,
  })),
}));

import {
  declareCustomerUnavailable,
  recordCustomerArrival,
  recordCustomerCallAttempt,
  startCustomerUnavailableWait,
  uploadCustomerUnavailableEvidence,
} from '@/app/actions/customerUnavailableActions';
import { markOrderAsDeliveredRider } from '@/app/actions/riderActions.server';
import { getOrderReturnOtp, verifyReturnHandbackOtp } from '@/app/actions/returnOtpActions';
import { resetRateLimits } from '@/lib/rateLimit';
import { getRestoCoordinates } from '@/lib/validation';
import { mintAdminToken, mintRiderToken } from '../support/auth';
import { acquireStorefrontBaseline } from '../support/baseline';
import { integrationRequest } from '../support/requestContext';
import {
  createRider,
  deleteCustomerByPhones,
  deleteRider,
  getOrder,
  resolveRestaurantId,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';
import {
  deleteBatchAndOrders,
  elapseWait,
  evidenceForm,
  getCaseByOrder,
  getReturnRow,
  pastIso,
  patchOrder,
  pngFile,
  seedCuBatchPair,
  setRiderAt,
} from './helpers';

const TAG = `IT-CU-DECL-${uniqueSuffix()}`;
const REST = getRestoCoordinates();
const DEST = { lat: REST.lat + 0.002, lng: REST.lng };

let restoreBaseline: () => Promise<void>;
const createdOrderIds: string[] = [];
const createdBatchIds: string[] = [];
const createdRiderIds: string[] = [];
const phones: string[] = [];

interface RazorpayStub {
  payments: {
    fetch: ReturnType<typeof vi.fn>;
    refund: ReturnType<typeof vi.fn>;
  };
}

function stubRazorpay(
  options: {
    payment?: { amount: number; amount_refunded?: number; fee?: number };
    refund?: { id: string; status: string; amount?: number };
    refundThrows?: Error;
  } = {},
): RazorpayStub {
  const payment = options.payment ?? { amount: 50000, amount_refunded: 0, fee: 0 };
  const stub: RazorpayStub = {
    payments: {
      fetch: vi.fn(async () => payment),
      refund: vi.fn(async () => {
        if (options.refundThrows) throw options.refundThrows;
        return options.refund ?? { id: 'rfnd_cu_test', status: 'processed', amount: 44000 };
      }),
    },
  };
  razorpayMocks.getRazorpayClient.mockResolvedValue(stub as never);
  return stub;
}

async function newRider() {
  const rider = await createRider({
    name: `${TAG}-RIDER-${uniqueSuffix()}`,
    phone: uniquePhone('86'),
    isOnline: true,
    currentLocation: DEST,
  });
  createdRiderIds.push(rider.id);
  return rider;
}

async function newOrder(
  riderId: string,
  overrides: Partial<SeedOrderInput> = {},
): Promise<{ id: string; phone: string }> {
  const phone = uniquePhone('79');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'out_for_delivery',
    paymentMethod: 'online',
    paymentStatus: 'paid',
    totalAmount: 500,
    deliveryFee: 40,
    distanceKm: 2.5,
    durationSeconds: 900,
    lat: DEST.lat,
    lng: DEST.lng,
    items: [{ name: 'Probe Dish', price: 460, quantity: 1 }],
    riderId,
    riderEarning: 52,
    riderBasePay: 40,
    riderReturnPay: 8,
    riderPeakPay: 4,
    pickupOtpVerifiedAt: new Date().toISOString(),
    razorpayPaymentId: `pay_TEST_${uniqueSuffix()}`,
    razorpayOrderId: `order_TEST_${uniqueSuffix()}`,
    paidAt: pastIso(10),
    whatsappOptIn: false,
    createdAt: pastIso(10),
    ...overrides,
  });
  createdOrderIds.push(id);
  return { id, phone };
}

const COD_OVERRIDES: Partial<SeedOrderInput> = {
  paymentMethod: 'cod',
  paymentStatus: 'pending',
  razorpayPaymentId: null,
  razorpayOrderId: null,
};

async function setCancellationFee(fee: number): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from('restaurant_settings')
    .update({ cancellation_fee: fee })
    .eq('id', 1)
    .select('cancellation_fee')
    .single();
  if (error) throw new Error(`[integration] set cancellation fee: ${error.message}`);
  expect(Number((data as { cancellation_fee?: number | string }).cancellation_fee)).toBe(fee);
}

async function signInAdmin(): Promise<void> {
  integrationRequest.setCookie('admin_session', await mintAdminToken());
}

async function patchCase(orderId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin
    .from('customer_unavailable_cases')
    .update(patch)
    .eq('order_id', orderId);
  if (error) throw new Error(`[integration] patch case ${orderId}: ${error.message}`);
}

async function prepareCase(orderId: string, riderId: string, token: string): Promise<string> {
  await setRiderAt(riderId, DEST.lat, DEST.lng, 0);
  const arrival = await recordCustomerArrival(token, orderId, riderId);
  expect(arrival.success, arrival.success ? '' : arrival.error).toBe(true);
  const first = await recordCustomerCallAttempt(token, orderId, riderId);
  expect(first.success, first.success ? '' : first.error).toBe(true);
  const start = await startCustomerUnavailableWait(token, orderId, riderId);
  expect(start.success, start.success ? '' : start.error).toBe(true);
  return start.data?.caseId ?? '';
}

async function prepareDeclarable(
  orderId: string,
  riderId: string,
  token: string,
): Promise<string> {
  const caseId = await prepareCase(orderId, riderId, token);
  await elapseWait(orderId, 8);
  const second = await recordCustomerCallAttempt(token, orderId, riderId);
  expect(second.success, second.success ? '' : second.error).toBe(true);
  const upload = await uploadCustomerUnavailableEvidence(evidenceForm(token, orderId, riderId, pngFile()));
  expect(upload.success, upload.success ? '' : upload.error).toBe(true);
  return caseId;
}

async function factsForOrder(orderId: string): Promise<
  Array<{
    id: string;
    source_kind: string;
    source_id: string;
    order_id: string | null;
    earned_at: string | null;
    amount: number | string | null;
    base_pay: number | string | null;
    return_pay: number | string | null;
    peak_pay: number | string | null;
    needs_review: boolean;
  }>
> {
  const { data, error } = await supabaseAdmin
    .from('rider_earnings')
    .select('id, source_kind, source_id, order_id, earned_at, amount, base_pay, return_pay, peak_pay, needs_review')
    .eq('order_id', orderId)
    .order('created_at', { ascending: true });
  if (error) throw new Error(`[integration] read earnings ${orderId}: ${error.message}`);
  return (data ?? []) as never;
}

async function returnCount(orderId: string): Promise<number> {
  const { count, error } = await supabaseAdmin
    .from('order_returns')
    .select('id', { count: 'exact', head: true })
    .eq('order_id', orderId);
  if (error) throw new Error(`[integration] count returns ${orderId}: ${error.message}`);
  return count ?? 0;
}

async function returnOtpExists(orderId: string): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('order_return_otps')
    .select('order_id')
    .eq('order_id', orderId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read return otp ${orderId}: ${error.message}`);
  return Boolean(data);
}

async function expectOrderUntouched(orderId: string, expectedPaymentStatus: string): Promise<void> {
  const order = await getOrder(orderId);
  expect(order.order_status).toBe('out_for_delivery');
  expect(order.cancelled_by).toBeNull();
  expect(order.cancel_reason).toBeNull();
  expect(order.cancellation_stage).toBeNull();
  expect(order.cancellation_refund_amount).toBeNull();
  expect(order.payment_status).toBe(expectedPaymentStatus);
  expect(order.rider_earning).toBe(52);
  expect(order.rider_base_pay).toBe(40);
  expect(order.rider_return_pay).toBe(8);
  expect(order.rider_peak_pay).toBe(4);
  expect(order.delivered_at).toBeNull();
  expect(await returnCount(orderId)).toBe(0);
  expect(await factsForOrder(orderId)).toHaveLength(0);
}

describe('customer unavailable atomic declaration #241 against hosted DB', () => {
  beforeAll(async () => {
    restoreBaseline = await acquireStorefrontBaseline();
  }, 60_000);

  afterEach(async () => {
    integrationRequest.reset();
    resetRateLimits();
    razorpayMocks.getRazorpayClient.mockReset();
    await supabaseAdmin.from('restaurant_settings').update({ cancellation_fee: 0 }).eq('id', 1);
    await deleteBatchAndOrders(
      createdOrderIds,
      createdBatchIds,
      createdRiderIds,
      phones,
      deleteCustomerByPhones,
      deleteRider,
    );
  });

  afterAll(async () => {
    await restoreBaseline?.();
  }, 60_000);

  it('refuses declarations before every prerequisite and leaves order, case, returns and earnings unchanged', async () => {
    const rider = await newRider();
    const other = await newRider();
    const token = await mintRiderToken(rider);
    const otherToken = await mintRiderToken(other);
    const { id: orderId } = await newOrder(rider.id, COD_OVERRIDES);

    const noCase = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(noCase.success).toBe(false);
    expect(noCase.reason).toBe('no_case');
    await expectOrderUntouched(orderId, 'pending');

    const caseId = await prepareCase(orderId, rider.id, token);
    expect(caseId).toBeTruthy();

    // Before the 7-minute wait elapses (also only one attempt so far).
    const early = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(early.success).toBe(false);
    expect(early.reason).toBe('wait_not_elapsed');
    await expectOrderUntouched(orderId, 'pending');

    await elapseWait(orderId, 8);
    const oneAttempt = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(oneAttempt.success).toBe(false);
    expect(oneAttempt.reason).toBe('attempts_required');
    await expectOrderUntouched(orderId, 'pending');

    const second = await recordCustomerCallAttempt(token, orderId, rider.id);
    expect(second.success).toBe(true);
    const noEvidence = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(noEvidence.success).toBe(false);
    expect(noEvidence.reason).toBe('evidence_required');
    await expectOrderUntouched(orderId, 'pending');

    const upload = await uploadCustomerUnavailableEvidence(evidenceForm(token, orderId, rider.id));
    expect(upload.success, upload.success ? '' : upload.error).toBe(true);

    // Missing arrival.
    const orderWithArrival = await getOrder(orderId);
    const arrivalAt = (orderWithArrival as unknown as { customer_arrival_at?: string | null })
      .customer_arrival_at;
    expect(arrivalAt).toBeTruthy();
    await patchOrder(orderId, { customer_arrival_at: null });
    const noArrival = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(noArrival.success).toBe(false);
    expect(noArrival.reason).toBe('arrival_required');
    await expectOrderUntouched(orderId, 'pending');
    await patchOrder(orderId, { customer_arrival_at: arrivalAt });

    // An out_for_delivery row without pickup proof is impossible: the DB
    // constraint rejects it, so the RPC's pickup_unverified guard is defense in
    // depth for legacy/NOT VALID rows.
    const { error: proofError } = await supabaseAdmin
      .from('orders')
      .update({ pickup_otp_verified_at: null })
      .eq('id', orderId);
    expect(proofError?.message).toContain('orders_out_for_delivery_requires_proof');
    await expectOrderUntouched(orderId, 'pending');

    // Wrong order status.
    await patchOrder(orderId, { order_status: 'ready' });
    const notActive = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(notActive.success).toBe(false);
    expect(notActive.reason).toBe('order_not_active');
    const stillReady = await getOrder(orderId);
    expect(stillReady.order_status).toBe('ready');
    expect(stillReady.cancelled_by).toBeNull();
    expect(stillReady.cancellation_stage).toBeNull();
    expect(stillReady.payment_status).toBe('pending');
    expect(stillReady.rider_earning).toBe(52);
    expect(await returnCount(orderId)).toBe(0);
    expect(await factsForOrder(orderId)).toHaveLength(0);
    await patchOrder(orderId, { order_status: 'out_for_delivery' });

    // Case already closed while order remains active.
    await patchCase(orderId, {
      status: 'resolved',
      outcome: 'cancelled',
      resolved_at: new Date().toISOString(),
    });
    const closedCase = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(closedCase.success).toBe(false);
    expect(closedCase.reason).toBe('case_not_active');
    await expectOrderUntouched(orderId, 'pending');
    await patchCase(orderId, { status: 'active', outcome: null, resolved_at: null });

    // Wrong rider and session mismatches.
    const wrongRider = await declareCustomerUnavailable(otherToken, orderId, other.id);
    expect(wrongRider.success).toBe(false);
    expect(wrongRider.reason).toBe('not_assigned');
    const mismatch = await declareCustomerUnavailable(otherToken, orderId, rider.id);
    expect(mismatch.success).toBe(false);
    expect(mismatch.error).toContain('Unauthorized');
    const ownerMismatch = await declareCustomerUnavailable(token, orderId, other.id);
    expect(ownerMismatch.success).toBe(false);
    expect(ownerMismatch.error).toContain('Unauthorized');
    await expectOrderUntouched(orderId, 'pending');

    const invalidId = await declareCustomerUnavailable(token, 'not-a-uuid', rider.id);
    expect(invalidId.success).toBe(false);
    expect(invalidId.error).toBe('Invalid order ID');
    const missingOrder = await declareCustomerUnavailable(token, randomUUID(), rider.id);
    expect(missingOrder.success).toBe(false);
    expect(missingOrder.reason).toBe('not_found');

    const caseRow = await getCaseByOrder(orderId);
    expect(caseRow?.status).toBe('active');
    expect(caseRow?.outcome).toBeNull();
    expect(caseRow?.declared_at).toBeNull();
    expect(caseRow?.resolved_at).toBeNull();
    expect(caseRow?.return_id).toBeNull();
    expect(caseRow?.refund_amount).toBeNull();
  });

  it('declares online atomically with stage-3 refund, base-only payout, return leg, retry safety and handback credit once', async () => {
    await setCancellationFee(20);
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const { id: orderId } = await newOrder(rider.id);
    const beforeOrder = await getOrder(orderId);
    const caseId = await prepareCase(orderId, rider.id, token);

    // Wait started 9 minutes ago, second attempt now (like 19:00 -> 19:09),
    // then declare without restarting the wait timer.
    await elapseWait(orderId, 9);
    const second = await recordCustomerCallAttempt(token, orderId, rider.id);
    expect(second.success).toBe(true);
    const upload = await uploadCustomerUnavailableEvidence(evidenceForm(token, orderId, rider.id));
    expect(upload.success, upload.success ? '' : upload.error).toBe(true);
    const caseBefore = await getCaseByOrder(orderId);
    expect(caseBefore?.wait_started_at).toBeTruthy();
    expect(caseBefore?.wait_expires_at).toBeTruthy();

    const provider = stubRazorpay();
    const declared = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(declared.success, declared.success ? '' : declared.error).toBe(true);
    const data = declared.data!;
    expect(data).toMatchObject({
      orderId,
      caseId,
      alreadyDeclared: false,
      refundAmount: 440,
      paymentMethod: 'online',
      paymentStatus: 'requires_refund',
      cancelledBy: 'customer_unreachable',
      cancellationStage: 3,
      returnLegEarning: 30,
      riderEarning: 40,
      riderBasePay: 40,
      riderReturnPay: 0,
      riderPeakPay: 0,
      batchId: null,
    });
    expect(data.declaredAt).toBeTruthy();
    expect(data.returnId).toBeTruthy();

    const order = await getOrder(orderId);
    expect(order).toMatchObject({
      order_status: 'cancelled',
      cancelled_by: 'customer_unreachable',
      cancel_reason: 'Customer unavailable after arrival',
      cancellation_stage: 3,
      cancellation_refund_amount: 440,
      payment_status: 'refunded',
      refund_status: 'refunded',
      refunded_amount: 440,
      rider_earning: 40,
      rider_base_pay: 40,
      rider_return_pay: 0,
      rider_peak_pay: 0,
      delivered_at: null,
    });

    expect(provider.payments.fetch).toHaveBeenCalledTimes(1);
    expect(provider.payments.fetch.mock.calls[0][0]).toBe(beforeOrder.razorpay_payment_id);
    expect(provider.payments.refund).toHaveBeenCalledTimes(1);
    expect(provider.payments.refund.mock.calls[0][0]).toBe(beforeOrder.razorpay_payment_id);
    expect(provider.payments.refund.mock.calls[0][1]).toMatchObject({ amount: 44000 });

    const caseAfter = await getCaseByOrder(orderId);
    expect(caseAfter).toMatchObject({
      status: 'declared',
      outcome: 'customer_unavailable',
      refund_amount: 440,
      return_id: data.returnId,
    });
    expect(caseAfter?.wait_started_at).toBe(caseBefore?.wait_started_at);
    expect(caseAfter?.wait_expires_at).toBe(caseBefore?.wait_expires_at);
    expect(caseAfter?.declared_at).toBe(data.declaredAt);
    expect(caseAfter?.resolved_at).toBe(caseAfter?.declared_at);
    expect(caseAfter?.evidence_object_path).toBeTruthy();
    expect(caseAfter?.evidence_purged_at).toBeNull();

    const returnRow = await getReturnRow(orderId);
    expect(returnRow).toMatchObject({
      order_id: orderId,
      rider_id: rider.id,
      batch_id: null,
      status: 'pending',
      return_leg_earning: 30,
    });
    expect(returnRow?.created_at).toBe(caseAfter?.declared_at);
    expect(returnRow?.confirmed_at).toBeNull();
    expect(returnRow?.handed_back_at).toBeNull();
    expect(await returnOtpExists(orderId)).toBe(true);

    let facts = await factsForOrder(orderId);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({
      source_kind: 'cancelled_after_pickup',
      source_id: orderId,
      order_id: orderId,
      needs_review: false,
    });
    expect(Number(facts[0].amount)).toBe(40);
    expect(Number(facts[0].base_pay)).toBe(40);
    expect(Number(facts[0].return_pay)).toBe(0);
    expect(Number(facts[0].peak_pay)).toBe(0);
    expect(facts[0].earned_at).toBeTruthy();

    // Retry returns the saved declaration without a second refund, return or fact.
    const retry = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(retry.success, retry.success ? '' : retry.error).toBe(true);
    expect(retry.data?.alreadyDeclared).toBe(true);
    expect(retry.data?.declaredAt).toBe(data.declaredAt);
    expect(retry.data?.returnId).toBe(data.returnId);
    expect(retry.data?.refundAmount).toBe(440);
    expect(provider.payments.refund).toHaveBeenCalledTimes(1);
    expect(await returnCount(orderId)).toBe(1);
    expect(await factsForOrder(orderId)).toHaveLength(1);
    expect((await getOrder(orderId)).payment_status).toBe('refunded');

    // Handback verification credits the ₹30 return leg exactly once (total ₹70).
    await signInAdmin();
    const otpRes = await getOrderReturnOtp(orderId);
    expect(otpRes.success, otpRes.success ? '' : otpRes.error).toBe(true);
    const otp = otpRes.data?.otp ?? '';
    expect(otp).toMatch(/^\d{4,10}$/);
    const handback = await verifyReturnHandbackOtp(token, orderId, otp);
    expect(handback.success, handback.success ? '' : handback.error).toBe(true);
    const returned = await getReturnRow(orderId);
    expect(returned).toMatchObject({
      status: 'returned',
      confirmed_by: 'rider',
      return_leg_earning: 30,
    });
    expect(returned?.handed_back_at).toBeTruthy();
    expect(returned?.confirmed_at).toBeTruthy();

    facts = await factsForOrder(orderId);
    expect(facts).toHaveLength(2);
    const returnFact = facts.find((f) => f.source_kind === 'return_leg');
    expect(returnFact).toBeTruthy();
    expect(returnFact?.source_id).toBe(returned?.id);
    expect(returnFact?.order_id).toBe(orderId);
    expect(Number(returnFact?.amount)).toBe(30);
    expect(Number(returnFact?.return_pay)).toBe(30);
    expect(returnFact?.base_pay).toBeNull();
    expect(returnFact?.peak_pay).toBeNull();
    expect(facts.reduce((sum, f) => sum + Number(f.amount ?? 0), 0)).toBe(70);
    expect(await returnCount(orderId)).toBe(1);
    expect((await getOrder(orderId)).rider_earning).toBe(40);

    // Repeat handback and repeat declaration never double-credit or re-refund.
    const handbackAgain = await verifyReturnHandbackOtp(token, orderId, otp);
    expect(handbackAgain.success).toBe(true);
    expect(await factsForOrder(orderId)).toHaveLength(2);
    expect((await getReturnRow(orderId))?.handed_back_at).toBe(returned?.handed_back_at);
    expect((await getOrder(orderId)).payment_status).toBe('refunded');

    const retryAfterHandback = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(retryAfterHandback.success).toBe(true);
    expect(retryAfterHandback.data?.alreadyDeclared).toBe(true);
    expect(provider.payments.refund).toHaveBeenCalledTimes(1);
    expect(await factsForOrder(orderId)).toHaveLength(2);
    expect(await returnCount(orderId)).toBe(1);
    expect((await getCaseByOrder(orderId))?.status).toBe('declared');
  });

  it('keeps the declaration saved with requires_refund and a warning when the refund provider is unavailable', async () => {
    await setCancellationFee(20);
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const { id: orderId } = await newOrder(rider.id);
    await prepareDeclarable(orderId, rider.id, token);

    razorpayMocks.getRazorpayClient.mockRejectedValue(new Error('Razorpay unavailable'));

    const declared = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(declared.success, declared.success ? '' : declared.error).toBe(true);
    expect(declared.warning).toContain('refund flagged for retry');
    expect(declared.data).toMatchObject({
      alreadyDeclared: false,
      refundAmount: 440,
      paymentStatus: 'requires_refund',
      cancellationStage: 3,
      riderEarning: 40,
      returnLegEarning: 30,
    });

    const order = await getOrder(orderId);
    expect(order.order_status).toBe('cancelled');
    expect(order.cancelled_by).toBe('customer_unreachable');
    expect(order.payment_status).toBe('requires_refund');
    expect(order.refund_status).toBe('none');
    expect(order.refunded_amount).toBeNull();
    expect(order.cancellation_refund_amount).toBe(440);
    expect(order.rider_earning).toBe(40);
    expect((await getCaseByOrder(orderId))?.status).toBe('declared');
    const returnRow = await getReturnRow(orderId);
    expect(returnRow?.status).toBe('pending');
    expect(returnRow?.return_leg_earning).toBe(30);
    expect(await factsForOrder(orderId)).toHaveLength(1);

    const retry = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(retry.success).toBe(true);
    expect(retry.data?.alreadyDeclared).toBe(true);
    expect((await getOrder(orderId)).payment_status).toBe('requires_refund');
    expect(await returnCount(orderId)).toBe(1);
    expect(await factsForOrder(orderId)).toHaveLength(1);
  });

  it('serializes concurrent declarations so exactly one return, one refund and one earning fact are created', async () => {
    await setCancellationFee(20);
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const { id: orderId } = await newOrder(rider.id);
    await prepareDeclarable(orderId, rider.id, token);
    const provider = stubRazorpay();

    const [first, second] = await Promise.all([
      declareCustomerUnavailable(token, orderId, rider.id),
      declareCustomerUnavailable(token, orderId, rider.id),
    ]);
    expect(first.success, first.success ? '' : first.error).toBe(true);
    expect(second.success, second.success ? '' : second.error).toBe(true);
    const alreadyFlags = [first.data?.alreadyDeclared, second.data?.alreadyDeclared].sort();
    expect(alreadyFlags).toEqual([false, true]);

    expect(provider.payments.refund).toHaveBeenCalledTimes(1);
    expect(await returnCount(orderId)).toBe(1);
    expect(await factsForOrder(orderId)).toHaveLength(1);
    const order = await getOrder(orderId);
    expect(order.order_status).toBe('cancelled');
    expect(order.cancelled_by).toBe('customer_unreachable');
    expect(order.cancellation_stage).toBe(3);
    expect(order.cancellation_refund_amount).toBe(440);
    expect(order.payment_status).toBe('refunded');
    expect(order.rider_earning).toBe(40);
    const caseRow = await getCaseByOrder(orderId);
    expect(caseRow?.status).toBe('declared');
    expect(caseRow?.refund_amount).toBe(440);
    expect((await getReturnRow(orderId))?.status).toBe('pending');
    expect((await getReturnRow(orderId))?.return_leg_earning).toBe(30);
  });

  it('resolves a delivery-vs-declaration race to one terminal outcome with no double payout or refund', async () => {
    await setCancellationFee(20);
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const { id: orderId } = await newOrder(rider.id);
    await prepareDeclarable(orderId, rider.id, token);
    await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
    const provider = stubRazorpay();

    const [deliverRes, declareRes] = await Promise.all([
      markOrderAsDeliveredRider(token, orderId, rider.id),
      declareCustomerUnavailable(token, orderId, rider.id),
    ]);

    const order = await getOrder(orderId);
    const caseRow = await getCaseByOrder(orderId);
    const facts = await factsForOrder(orderId);
    const deliveredWon = order.order_status === 'delivered';
    const cancelledWon = order.order_status === 'cancelled';
    expect(deliveredWon !== cancelledWon).toBe(true);

    if (deliveredWon) {
      expect(deliverRes.success, deliverRes.success ? '' : deliverRes.error).toBe(true);
      expect(declareRes.success).toBe(false);
      expect(['order_not_active', 'case_not_active']).toContain(declareRes.reason);
      expect(order.cancelled_by).toBeNull();
      expect(order.cancellation_stage).toBeNull();
      expect(order.cancellation_refund_amount).toBeNull();
      expect(order.payment_status).toBe('paid');
      expect(order.refund_status).toBe('none');
      expect(order.delivered_at).toBeTruthy();
      expect(order.rider_earning).toBe(52);
      expect(caseRow).toMatchObject({
        status: 'resolved',
        outcome: 'delivered',
        declared_at: null,
        refund_amount: null,
        return_id: null,
      });
      expect(caseRow?.resolved_at).toBeTruthy();
      expect(await returnCount(orderId)).toBe(0);
      expect(await returnOtpExists(orderId)).toBe(false);
      expect(provider.payments.refund).not.toHaveBeenCalled();
      expect(facts).toHaveLength(1);
      expect(facts[0]).toMatchObject({ source_kind: 'delivery', order_id: orderId });
      expect(Number(facts[0].amount)).toBe(52);
      expect(Number(facts[0].base_pay)).toBe(40);
      expect(Number(facts[0].return_pay)).toBe(8);
      expect(Number(facts[0].peak_pay)).toBe(4);

      const lateDeclare = await declareCustomerUnavailable(token, orderId, rider.id);
      expect(lateDeclare.success).toBe(false);
      expect(await factsForOrder(orderId)).toHaveLength(1);
      expect(await returnCount(orderId)).toBe(0);
      expect(provider.payments.refund).not.toHaveBeenCalled();
    } else {
      expect(cancelledWon).toBe(true);
      expect(declareRes.success, declareRes.success ? '' : declareRes.error).toBe(true);
      expect(deliverRes.success).toBe(false);
      expect(order.cancelled_by).toBe('customer_unreachable');
      expect(order.cancellation_stage).toBe(3);
      expect(order.cancellation_refund_amount).toBe(440);
      expect(order.payment_status).toBe('refunded');
      expect(order.delivered_at).toBeNull();
      expect(order.rider_earning).toBe(40);
      expect(caseRow).toMatchObject({
        status: 'declared',
        outcome: 'customer_unavailable',
        refund_amount: 440,
      });
      expect(caseRow?.declared_at).toBeTruthy();
      expect(await returnCount(orderId)).toBe(1);
      expect((await getReturnRow(orderId))?.return_leg_earning).toBe(30);
      expect(provider.payments.refund).toHaveBeenCalledTimes(1);
      expect(facts).toHaveLength(1);
      expect(facts[0]).toMatchObject({ source_kind: 'cancelled_after_pickup', order_id: orderId });
      expect(Number(facts[0].amount)).toBe(40);
      expect(Number(facts[0].base_pay)).toBe(40);
      expect(Number(facts[0].return_pay)).toBe(0);
      expect(Number(facts[0].peak_pay)).toBe(0);

      const lateDeliver = await markOrderAsDeliveredRider(token, orderId, rider.id);
      expect(lateDeliver.success).toBe(false);
      expect(await factsForOrder(orderId)).toHaveLength(1);
      expect(await returnCount(orderId)).toBe(1);
      expect(provider.payments.refund).toHaveBeenCalledTimes(1);
      expect((await getOrder(orderId)).delivered_at).toBeNull();
    }
  });

  it('declares an unpaid COD order without flagging or executing a refund', async () => {
    await setCancellationFee(20);
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const { id: orderId } = await newOrder(rider.id, COD_OVERRIDES);
    await prepareDeclarable(orderId, rider.id, token);

    const declared = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(declared.success, declared.success ? '' : declared.error).toBe(true);
    expect(declared.data).toMatchObject({
      alreadyDeclared: false,
      refundAmount: 440,
      paymentMethod: 'cod',
      paymentStatus: 'pending',
      cancelledBy: 'customer_unreachable',
      cancellationStage: 3,
      returnLegEarning: 30,
      riderEarning: 40,
      riderReturnPay: 0,
      riderPeakPay: 0,
    });
    expect(declared.warning).toBeUndefined();
    expect(razorpayMocks.getRazorpayClient).not.toHaveBeenCalled();

    const order = await getOrder(orderId);
    expect(order).toMatchObject({
      order_status: 'cancelled',
      cancelled_by: 'customer_unreachable',
      cancellation_stage: 3,
      cancellation_refund_amount: 440,
      payment_status: 'pending',
      refund_status: 'none',
      refunded_amount: null,
      rider_earning: 40,
      rider_return_pay: 0,
      rider_peak_pay: 0,
    });
    expect((await getCaseByOrder(orderId))?.status).toBe('declared');
    const returnRow = await getReturnRow(orderId);
    expect(returnRow?.status).toBe('pending');
    expect(returnRow?.return_leg_earning).toBe(30);
    expect(await returnOtpExists(orderId)).toBe(true);
    const facts = await factsForOrder(orderId);
    expect(facts).toHaveLength(1);
    expect(facts[0]).toMatchObject({ source_kind: 'cancelled_after_pickup' });
    expect(Number(facts[0].amount)).toBe(40);
  });

  it('refuses stop 2 while stop 1 is active and allows it after stop 1 is delivered or cancelled', async () => {
    // Stop 1 cancelled -> stop 2 declarable.
    const riderA = await newRider();
    const tokenA = await mintRiderToken(riderA);
    const stop1A = await newOrder(riderA.id, { ...COD_OVERRIDES, riderEarning: 40, riderBasePay: 40, riderReturnPay: 0, riderPeakPay: 0 });
    const stop2A = await newOrder(riderA.id, { ...COD_OVERRIDES, riderEarning: 40, riderBasePay: 40, riderReturnPay: 0, riderPeakPay: 0 });
    const batchA = await seedCuBatchPair({
      riderId: riderA.id,
      riderPhone: riderA.phone,
      stop1Id: stop1A.id,
      stop2Id: stop2A.id,
    });
    createdBatchIds.push(batchA);
    await prepareDeclarable(stop2A.id, riderA.id, tokenA);

    const blocked = await declareCustomerUnavailable(tokenA, stop2A.id, riderA.id);
    expect(blocked.success).toBe(false);
    expect(blocked.reason).toBe('stop_1_active');
    const blockedOrder = await getOrder(stop2A.id);
    expect(blockedOrder).toMatchObject({
      order_status: 'out_for_delivery',
      cancelled_by: null,
      cancellation_stage: null,
      cancellation_refund_amount: null,
      payment_status: 'pending',
      rider_earning: 40,
      rider_base_pay: 40,
      rider_return_pay: 0,
      rider_peak_pay: 0,
      batch_id: batchA,
    });
    expect(await returnCount(stop2A.id)).toBe(0);
    expect(await factsForOrder(stop2A.id)).toHaveLength(0);

    await patchOrder(stop1A.id, {
      order_status: 'cancelled',
      cancelled_by: 'customer',
      cancellation_stage: 3,
      cancel_reason: 'Customer cancelled',
    });
    const allowed = await declareCustomerUnavailable(tokenA, stop2A.id, riderA.id);
    expect(allowed.success, allowed.success ? '' : allowed.error).toBe(true);
    expect(allowed.data?.cancelledBy).toBe('customer_unreachable');
    const returnA = await getReturnRow(stop2A.id);
    expect(returnA?.status).toBe('pending');
    expect(returnA?.return_leg_earning).toBe(30);
    expect(returnA?.batch_id).toBe(batchA);
    const batchRowA = await supabaseAdmin.from('batches').select('id').eq('id', batchA).maybeSingle();
    expect(batchRowA.data).toBeNull();
    expect((await getOrder(stop2A.id)).batch_id).toBeNull();
    expect((await getOrder(stop2A.id)).batch_index).toBeNull();
    const factsA = await factsForOrder(stop2A.id);
    expect(factsA).toHaveLength(1);
    expect(factsA[0].source_kind).toBe('cancelled_after_pickup');
    expect(Number(factsA[0].amount)).toBe(40);

    // Stop 1 delivered -> stop 2 declarable.
    const riderB = await newRider();
    const tokenB = await mintRiderToken(riderB);
    const stop1B = await newOrder(riderB.id, { ...COD_OVERRIDES, riderEarning: 40, riderBasePay: 40, riderReturnPay: 0, riderPeakPay: 0 });
    const stop2B = await newOrder(riderB.id, { ...COD_OVERRIDES, riderEarning: 40, riderBasePay: 40, riderReturnPay: 0, riderPeakPay: 0 });
    const batchB = await seedCuBatchPair({
      riderId: riderB.id,
      riderPhone: riderB.phone,
      stop1Id: stop1B.id,
      stop2Id: stop2B.id,
    });
    createdBatchIds.push(batchB);
    await prepareDeclarable(stop2B.id, riderB.id, tokenB);

    const blockedB = await declareCustomerUnavailable(tokenB, stop2B.id, riderB.id);
    expect(blockedB.success).toBe(false);
    expect(blockedB.reason).toBe('stop_1_active');

    await patchOrder(stop1B.id, {
      order_status: 'delivered',
      delivered_at: new Date().toISOString(),
    });
    const allowedB = await declareCustomerUnavailable(tokenB, stop2B.id, riderB.id);
    expect(allowedB.success, allowedB.success ? '' : allowedB.error).toBe(true);
    expect((await getOrder(stop2B.id)).order_status).toBe('cancelled');
    expect((await getReturnRow(stop2B.id))?.status).toBe('pending');
    expect((await getReturnRow(stop2B.id))?.return_leg_earning).toBe(30);
    expect((await getReturnRow(stop2B.id))?.batch_id).toBe(batchB);
    const batchRowB = await supabaseAdmin.from('batches').select('id').eq('id', batchB).maybeSingle();
    expect(batchRowB.data).toBeNull();
    expect((await getOrder(stop2B.id)).batch_id).toBeNull();
  });

  it('declaring stop 1 releases the sibling solo so it stays active and deliverable independently', async () => {
    await setCancellationFee(20);
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const stop1 = await newOrder(rider.id, { ...COD_OVERRIDES, riderEarning: 40, riderBasePay: 40, riderReturnPay: 0, riderPeakPay: 0 });
    const stop2 = await newOrder(rider.id, { ...COD_OVERRIDES, riderEarning: 40, riderBasePay: 40, riderReturnPay: 0, riderPeakPay: 0 });
    const batchId = await seedCuBatchPair({
      riderId: rider.id,
      riderPhone: rider.phone,
      stop1Id: stop1.id,
      stop2Id: stop2.id,
    });
    createdBatchIds.push(batchId);
    await prepareDeclarable(stop1.id, rider.id, token);

    const declared = await declareCustomerUnavailable(token, stop1.id, rider.id);
    expect(declared.success, declared.success ? '' : declared.error).toBe(true);
    expect(declared.warning).toBeUndefined();

    const cancelled = await getOrder(stop1.id);
    expect(cancelled).toMatchObject({
      order_status: 'cancelled',
      cancelled_by: 'customer_unreachable',
      cancellation_stage: 3,
      rider_earning: 40,
      rider_return_pay: 0,
      rider_peak_pay: 0,
    });
    const returnRow = await getReturnRow(stop1.id);
    expect(returnRow).toMatchObject({
      status: 'pending',
      return_leg_earning: 30,
      batch_id: batchId,
    });
    const batchRow = await supabaseAdmin.from('batches').select('id').eq('id', batchId).maybeSingle();
    expect(batchRow.data).toBeNull();

    const survivor = await getOrder(stop2.id);
    expect(survivor).toMatchObject({
      order_status: 'out_for_delivery',
      rider_id: rider.id,
      batch_id: null,
      batch_index: null,
      rider_earning: 30,
      rider_base_pay: 30,
      rider_return_pay: 0,
      rider_peak_pay: 0,
      duration_seconds: 420,
      eta_minutes: 7,
    });
    expect((await getCaseByOrder(stop2.id))).toBeNull();
    expect(await factsForOrder(stop2.id)).toHaveLength(0);
    const stop1Facts = await factsForOrder(stop1.id);
    expect(stop1Facts).toHaveLength(1);
    expect(stop1Facts[0].source_kind).toBe('cancelled_after_pickup');
    expect(Number(stop1Facts[0].amount)).toBe(40);

    // Sibling continues independently and delivers with its solo payout.
    await setRiderAt(rider.id, DEST.lat, DEST.lng, 0);
    const delivered = await markOrderAsDeliveredRider(token, stop2.id, rider.id);
    expect(delivered.success, delivered.success ? '' : delivered.error).toBe(true);
    const deliveredRow = await getOrder(stop2.id);
    expect(deliveredRow.order_status).toBe('delivered');
    expect(deliveredRow.rider_earning).toBe(30);
    const stop2Facts = await factsForOrder(stop2.id);
    expect(stop2Facts).toHaveLength(1);
    expect(stop2Facts[0].source_kind).toBe('delivery');
    expect(Number(stop2Facts[0].amount)).toBe(30);
    expect(await factsForOrder(stop1.id)).toHaveLength(1);
    expect((await getReturnRow(stop1.id))?.status).toBe('pending');
  });

  it('rolls the whole declaration back when return creation fails and allows a clean retry', async () => {
    await setCancellationFee(20);
    const rider = await newRider();
    const token = await mintRiderToken(rider);
    const { id: orderId } = await newOrder(rider.id, COD_OVERRIDES);
    await prepareDeclarable(orderId, rider.id, token);

    // Pre-inserting a return row makes the RPC's INSERT hit the unique
    // order_id constraint and abort the transaction.
    const { error: blockerError } = await supabaseAdmin.from('order_returns').insert({
      order_id: orderId,
      rider_id: rider.id,
      restaurant_id: await resolveRestaurantId(),
      status: 'pending',
      return_leg_earning: 0,
    });
    expect(blockerError).toBeNull();

    const failed = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(failed.success).toBe(false);
    expect(failed.error).toContain('Could not complete the declaration');

    const order = await getOrder(orderId);
    expect(order).toMatchObject({
      order_status: 'out_for_delivery',
      cancelled_by: null,
      cancel_reason: null,
      cancellation_stage: null,
      cancellation_refund_amount: null,
      payment_status: 'pending',
      rider_earning: 52,
      rider_base_pay: 40,
      rider_return_pay: 8,
      rider_peak_pay: 4,
      delivered_at: null,
    });
    const caseRow = await getCaseByOrder(orderId);
    expect(caseRow).toMatchObject({
      status: 'active',
      outcome: null,
      declared_at: null,
      resolved_at: null,
      refund_amount: null,
      return_id: null,
      evidence_purged_at: null,
    });
    expect(caseRow?.evidence_object_path).toBeTruthy();
    expect(await factsForOrder(orderId)).toHaveLength(0);
    expect(await returnOtpExists(orderId)).toBe(false);
    expect(await returnCount(orderId)).toBe(1);

    const { error: clearError } = await supabaseAdmin
      .from('order_returns')
      .delete()
      .eq('order_id', orderId);
    expect(clearError).toBeNull();
    expect(await returnCount(orderId)).toBe(0);

    const retried = await declareCustomerUnavailable(token, orderId, rider.id);
    expect(retried.success, retried.success ? '' : retried.error).toBe(true);
    expect(retried.data?.alreadyDeclared).toBe(false);
    expect(retried.data?.refundAmount).toBe(440);
    expect(retried.data?.returnId).toBeTruthy();
    const cancelled = await getOrder(orderId);
    expect(cancelled.order_status).toBe('cancelled');
    expect(cancelled.cancelled_by).toBe('customer_unreachable');
    expect(cancelled.cancellation_stage).toBe(3);
    expect(cancelled.rider_earning).toBe(40);
    const returnRow = await getReturnRow(orderId);
    expect(returnRow?.id).toBe(retried.data?.returnId);
    expect(returnRow?.status).toBe('pending');
    expect(returnRow?.return_leg_earning).toBe(30);
    expect((await getCaseByOrder(orderId))?.status).toBe('declared');
    expect(await factsForOrder(orderId)).toHaveLength(1);
    expect(await returnOtpExists(orderId)).toBe(true);
  });
});

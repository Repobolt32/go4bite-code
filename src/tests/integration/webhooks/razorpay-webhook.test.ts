import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const razorpayMocks = vi.hoisted(() => ({
  getRazorpayClient: vi.fn(),
}));

vi.mock('@/lib/razorpay', () => ({
  getRazorpayClient: razorpayMocks.getRazorpayClient,
}));

import { POST } from '@/app/api/webhook/razorpay/route';
import { getDeploymentTenantId, resolveRazorpayCredentials } from '@/lib/razorpayCredentials';
import { signWebhookBody, signedWebhookHeaders, unsignedWebhookHeaders } from '../support/webhook';
import {
  deleteCustomerByPhones,
  deleteOrder,
  deleteWebhookEvents,
  getOrder,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
} from '../support/db';

const TAG = `IT-WH-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const createdEventIds: string[] = [];
const phones: string[] = [];
let webhookSecret = '';

interface PaymentFetchResult {
  id: string;
  status: string;
  amount: number;
  amount_refunded?: number;
  fee?: number;
}

function stubProviderFetch(
  result: PaymentFetchResult | Error | (() => Promise<PaymentFetchResult>)
) {
  const fetch = vi.fn(async () => {
    if (result instanceof Error) throw result;
    if (typeof result === 'function') return result();
    return result;
  });
  razorpayMocks.getRazorpayClient.mockResolvedValue({ payments: { fetch } } as never);
  return fetch;
}

function paymentCapturedBody(razorpayOrderId: string, paymentId: string, amountPaise = 24000): string {
  return JSON.stringify({
    entity: 'event',
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: razorpayOrderId,
          status: 'captured',
          amount: amountPaise,
          currency: 'INR',
        },
      },
    },
  });
}

function refundProcessedBody(paymentId: string, refundId: string, amountPaise: number): string {
  return JSON.stringify({
    entity: 'event',
    event: 'refund.processed',
    payload: {
      refund: {
        entity: {
          id: refundId,
          payment_id: paymentId,
          status: 'processed',
          amount: amountPaise,
        },
      },
    },
  });
}

async function postWebhook(
  rawBody: string,
  headers: Record<string, string>
): Promise<{ status: number; json: Record<string, unknown> }> {
  const req = new NextRequest('http://localhost/api/webhook/razorpay', {
    method: 'POST',
    headers,
    body: rawBody,
  });
  const res = await POST(req);
  const json = (await res.json()) as Record<string, unknown>;
  return { status: res.status, json };
}

async function newPendingOnlineOrder(rpOrderId: string, rpPaymentId?: string) {
  const phone = uniquePhone('85');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'created',
    paymentMethod: 'online',
    paymentStatus: 'pending',
    totalAmount: 240,
    deliveryFee: 40,
    distanceKm: 3,
    razorpayOrderId: rpOrderId,
    razorpayPaymentId: rpPaymentId ?? null,
    createdAt: new Date().toISOString(),
  });
  createdOrderIds.push(id);
  return { id, phone };
}

async function ledgerRow(eventId: string) {
  const { data, error } = await supabaseAdmin
    .from('webhook_events')
    .select('event_id, event_type, status, attempts, last_error, processed_at')
    .eq('event_id', eventId)
    .maybeSingle();
  if (error) throw new Error(`[integration] ledger read failed: ${error.message}`);
  return data as {
    event_id: string;
    event_type: string;
    status: string;
    attempts: number;
    last_error: string | null;
    processed_at: string | null;
  } | null;
}

async function eventRowCount(eventId: string): Promise<number> {
  const { count, error } = await supabaseAdmin
    .from('webhook_events')
    .select('event_id', { count: 'exact', head: true })
    .eq('event_id', eventId);
  if (error) throw new Error(`[integration] ledger count failed: ${error.message}`);
  return count ?? 0;
}

describe('Razorpay webhook route against the real DB + real signature check', () => {
  beforeAll(async () => {
    const tenantId = await getDeploymentTenantId();
    const creds = await resolveRazorpayCredentials(tenantId);
    if (!creds.webhookSecret) {
      throw new Error(
        '[integration] Razorpay webhook secret unavailable — set RAZORPAY_WEBHOOK_SECRET or save credentials for the test tenant'
      );
    }
    webhookSecret = creds.webhookSecret;
  });

  afterEach(async () => {
    razorpayMocks.getRazorpayClient.mockReset();
    for (const id of createdOrderIds.splice(0)) {
      await deleteOrder(id);
    }
    for (const phone of phones.splice(0)) {
      await deleteCustomerByPhones([phone]);
    }
    await deleteWebhookEvents(createdEventIds.splice(0));
  });

  afterAll(async () => {
    for (const id of createdOrderIds) await deleteOrder(id);
    await deleteWebhookEvents(createdEventIds);
  });

  it('marks an order paid only after a valid signed payment.captured and provider capture verification', async () => {
    const rpOrderId = `order_cap_${uniqueSuffix()}`;
    const rpPaymentId = `pay_cap_${uniqueSuffix()}`;
    const { id: orderId } = await newPendingOnlineOrder(rpOrderId);
    const providerFetch = stubProviderFetch({
      id: rpPaymentId,
      status: 'captured',
      amount: 24000,
      amount_refunded: 0,
    });

    const eventId = `evt_cap_${uniqueSuffix()}`;
    createdEventIds.push(eventId);
    const rawBody = paymentCapturedBody(rpOrderId, rpPaymentId);
    const response = await postWebhook(
      rawBody,
      signedWebhookHeaders(rawBody, webhookSecret, eventId)
    );

    expect(response.status).toBe(200);
    expect(response.json).toMatchObject({ received: true });
    expect(providerFetch).toHaveBeenCalledWith(rpPaymentId);

    const order = await getOrder(orderId);
    expect(order.payment_status).toBe('paid');
    expect(order.order_status).toBe('confirmed');
    expect(order.razorpay_payment_id).toBe(rpPaymentId);
    expect(order.paid_at).toBeTruthy();

    const ledger = await ledgerRow(eventId);
    expect(ledger).not.toBeNull();
    expect(ledger?.status).toBe('processed');
    expect(ledger?.processed_at).toBeTruthy();
    expect(ledger?.last_error).toBeNull();
  });

  it('rejects a bad signature before claiming or mutating anything', async () => {
    const rpOrderId = `order_badsig_${uniqueSuffix()}`;
    const rpPaymentId = `pay_badsig_${uniqueSuffix()}`;
    const { id: orderId } = await newPendingOnlineOrder(rpOrderId);
    const providerFetch = stubProviderFetch({
      id: rpPaymentId,
      status: 'captured',
      amount: 24000,
    });

    const eventId = `evt_badsig_${uniqueSuffix()}`;
    const rawBody = paymentCapturedBody(rpOrderId, rpPaymentId);
    const response = await postWebhook(rawBody, {
      'content-type': 'application/json',
      'x-razorpay-signature': signWebhookBody(rawBody, 'wrong-secret'),
      'x-razorpay-event-id': eventId,
    });

    expect(response.status).toBe(400);
    expect(providerFetch).not.toHaveBeenCalled();
    expect((await getOrder(orderId)).payment_status).toBe('pending');
    expect(await eventRowCount(eventId)).toBe(0);
  });

  it('rejects a signed event missing x-razorpay-event-id', async () => {
    const rpOrderId = `order_noevt_${uniqueSuffix()}`;
    const rpPaymentId = `pay_noevt_${uniqueSuffix()}`;
    const { id: orderId } = await newPendingOnlineOrder(rpOrderId);
    stubProviderFetch({ id: rpPaymentId, status: 'captured', amount: 24000 });

    const rawBody = paymentCapturedBody(rpOrderId, rpPaymentId);
    const response = await postWebhook(rawBody, unsignedWebhookHeaders(''));

    expect(response.status).toBe(400);
    expect((await getOrder(orderId)).payment_status).toBe('pending');
  });

  it('acknowledges a replay with duplicate:true and applies the capture once', async () => {
    const rpOrderId = `order_replay_${uniqueSuffix()}`;
    const rpPaymentId = `pay_replay_${uniqueSuffix()}`;
    const { id: orderId } = await newPendingOnlineOrder(rpOrderId);
    const providerFetch = stubProviderFetch({
      id: rpPaymentId,
      status: 'captured',
      amount: 24000,
      amount_refunded: 0,
    });

    const eventId = `evt_replay_${uniqueSuffix()}`;
    createdEventIds.push(eventId);
    const rawBody = paymentCapturedBody(rpOrderId, rpPaymentId);
    const headers = signedWebhookHeaders(rawBody, webhookSecret, eventId);

    const first = await postWebhook(rawBody, headers);
    expect(first.status).toBe(200);
    const paidAt = (await getOrder(orderId)).paid_at;
    expect(paidAt).toBeTruthy();

    const second = await postWebhook(rawBody, headers);
    expect(second.status).toBe(200);
    expect(second.json).toMatchObject({ received: true, duplicate: true });
    expect(providerFetch).toHaveBeenCalledTimes(1);

    const order = await getOrder(orderId);
    expect(order.payment_status).toBe('paid');
    expect(order.paid_at).toBe(paidAt);
    expect(await eventRowCount(eventId)).toBe(1);
  });

  it('flags requires_refund and acks on a captured-amount mismatch', async () => {
    const rpOrderId = `order_mismatch_${uniqueSuffix()}`;
    const rpPaymentId = `pay_mismatch_${uniqueSuffix()}`;
    const { id: orderId } = await newPendingOnlineOrder(rpOrderId);
    stubProviderFetch({
      id: rpPaymentId,
      status: 'captured',
      amount: 10000,
      amount_refunded: 0,
    });

    const eventId = `evt_mismatch_${uniqueSuffix()}`;
    createdEventIds.push(eventId);
    const rawBody = paymentCapturedBody(rpOrderId, rpPaymentId);
    const response = await postWebhook(
      rawBody,
      signedWebhookHeaders(rawBody, webhookSecret, eventId)
    );

    expect(response.status).toBe(200);
    const order = await getOrder(orderId);
    expect(order.payment_status).toBe('requires_refund');
    expect(order.order_status).toBe('created');
    expect(order.razorpay_payment_id).toBe(rpPaymentId);
    expect((await ledgerRow(eventId))?.status).toBe('processed');
  });

  it('returns 500, leaves the order pending, and records a failed ledger row when provider verification fails', async () => {
    const rpOrderId = `order_provfail_${uniqueSuffix()}`;
    const rpPaymentId = `pay_provfail_${uniqueSuffix()}`;
    const { id: orderId } = await newPendingOnlineOrder(rpOrderId);
    stubProviderFetch(new Error('provider timeout'));

    const eventId = `evt_provfail_${uniqueSuffix()}`;
    createdEventIds.push(eventId);
    const rawBody = paymentCapturedBody(rpOrderId, rpPaymentId);
    const response = await postWebhook(
      rawBody,
      signedWebhookHeaders(rawBody, webhookSecret, eventId)
    );

    expect(response.status).toBe(500);
    expect((await getOrder(orderId)).payment_status).toBe('pending');
    const ledger = await ledgerRow(eventId);
    expect(ledger?.status).toBe('failed');
    expect(ledger?.last_error).toBeTruthy();
  });

  it('returns 500 and records a retryable failure for a payment.captured on an unknown order', async () => {
    const rpOrderId = `order_missing_${uniqueSuffix()}`;
    const rpPaymentId = `pay_missing_${uniqueSuffix()}`;
    const eventId = `evt_missing_${uniqueSuffix()}`;
    createdEventIds.push(eventId);
    const rawBody = paymentCapturedBody(rpOrderId, rpPaymentId);

    const response = await postWebhook(
      rawBody,
      signedWebhookHeaders(rawBody, webhookSecret, eventId)
    );

    expect(response.status).toBe(500);
    const ledger = await ledgerRow(eventId);
    expect(ledger?.status).toBe('failed');
    expect(ledger?.event_type).toBe('payment.captured');
  });

  it('closes a refund_processing order to refunded only when provider amount_refunded covers the entitlement', async () => {
    const rpOrderId = `order_refund_${uniqueSuffix()}`;
    const rpPaymentId = `pay_refund_${uniqueSuffix()}`;
    const phone = uniquePhone('84');
    phones.push(phone);
    const orderId = await seedOrder({
      customerName: `${TAG}-REFUND`,
      phone,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'refund_processing',
      totalAmount: 240,
      deliveryFee: 40,
      razorpayOrderId: rpOrderId,
      razorpayPaymentId: rpPaymentId,
      cancellationStage: 2,
      cancellationRefundAmount: 200,
    });
    createdOrderIds.push(orderId);
    stubProviderFetch({
      id: rpPaymentId,
      status: 'captured',
      amount: 24000,
      amount_refunded: 20000,
      fee: 0,
    });

    const eventId = `evt_refund_${uniqueSuffix()}`;
    createdEventIds.push(eventId);
    const rawBody = refundProcessedBody(rpPaymentId, `rfnd_${uniqueSuffix()}`, 20000);
    const response = await postWebhook(
      rawBody,
      signedWebhookHeaders(rawBody, webhookSecret, eventId)
    );

    expect(response.status).toBe(200);
    const order = await getOrder(orderId);
    expect(order.payment_status).toBe('refunded');
    expect(order.refund_status).toBe('refunded');
    expect(Number(order.refunded_amount)).toBe(200);
    expect((await ledgerRow(eventId))?.status).toBe('processed');
  });

  it('keeps a partial refund in requires_refund when provider amount_refunded is below the entitlement', async () => {
    const rpOrderId = `order_partial_${uniqueSuffix()}`;
    const rpPaymentId = `pay_partial_${uniqueSuffix()}`;
    const phone = uniquePhone('83');
    phones.push(phone);
    const orderId = await seedOrder({
      customerName: `${TAG}-PARTIAL`,
      phone,
      orderStatus: 'cancelled',
      paymentMethod: 'online',
      paymentStatus: 'refund_processing',
      totalAmount: 240,
      deliveryFee: 40,
      razorpayOrderId: rpOrderId,
      razorpayPaymentId: rpPaymentId,
      cancellationStage: 2,
      cancellationRefundAmount: 200,
    });
    createdOrderIds.push(orderId);
    stubProviderFetch({
      id: rpPaymentId,
      status: 'captured',
      amount: 24000,
      amount_refunded: 10000,
      fee: 0,
    });

    const eventId = `evt_partial_${uniqueSuffix()}`;
    createdEventIds.push(eventId);
    const rawBody = refundProcessedBody(rpPaymentId, `rfnd_partial_${uniqueSuffix()}`, 10000);
    const response = await postWebhook(
      rawBody,
      signedWebhookHeaders(rawBody, webhookSecret, eventId)
    );

    expect(response.status).toBe(200);
    const order = await getOrder(orderId);
    expect(order.payment_status).toBe('requires_refund');
    expect(order.refund_status).not.toBe('refunded');
    expect(Number(order.refunded_amount)).toBe(100);
  });
});

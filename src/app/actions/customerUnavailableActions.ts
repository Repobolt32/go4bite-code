'use server';

import { randomUUID } from 'node:crypto';
import { after } from 'next/server';
import { revalidatePath } from 'next/cache';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { verifyAdminSession, verifyRiderToken } from '@/lib/auth';
import { isValidUUID } from '@/lib/validation';
import { logger } from '@/lib/logger';
import { detectImageType, extensionForImageType } from '@/lib/imageSignature';
import { loadCancellationFee } from '@/lib/orderSettings';
import { getRiderPayoutConfig } from '@/lib/riderPayoutConfig';
import { calculateRiderPayout } from '@/lib/riderPayout';
import { ensureReturnOtp } from '@/lib/otpIssuer';
import { executeRefund } from '@/lib/refundExecution';
import { dissolveBatchForOrder } from '@/lib/batchDissolution';
import { rateLimit } from '@/lib/rateLimit';
import {
  CUSTOMER_UNAVAILABLE_ALERT_EVENT,
  CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET,
  CUSTOMER_UNAVAILABLE_EVIDENCE_EXTENSIONS,
  CUSTOMER_UNAVAILABLE_EVIDENCE_MAX_BYTES,
  CUSTOMER_UNAVAILABLE_EVIDENCE_TYPES,
  alertStateFor,
  customerUnavailableRefusalMessage,
  evidenceObjectPath,
  type CustomerUnavailableAttemptInfo,
  type CustomerUnavailableCaseReview,
  type CustomerUnavailableCaseView,
  type CustomerUnavailableEvidenceInfo,
  type CustomerUnavailableTimelineEvent,
} from '@/lib/customerUnavailable';

interface ActionResult<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  reason?: string;
  warning?: string;
}

function firstRow<T>(data: T[] | T | null | undefined): T | null {
  if (Array.isArray(data)) return (data[0] as T | undefined) ?? null;
  return (data as T | null | undefined) ?? null;
}

async function authorizeRider(
  sessionToken: string,
  riderId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!isValidUUID(riderId)) return { ok: false, error: 'Invalid rider ID' };
  const session = await verifyRiderToken(sessionToken);
  if (!session.success) return { ok: false, error: session.error ?? 'Unauthorized' };
  if (!session.session || session.session.id !== riderId) {
    return { ok: false, error: 'Unauthorized: rider session does not match' };
  }
  return { ok: true };
}

function kickWhatsAppOutboxSafe(): void {
  try {
    if (typeof after === 'function') {
      after(async () => {
        try {
          const { runWhatsAppOutbox } = await import('@/lib/whatsappOutbox');
          await runWhatsAppOutbox(5);
        } catch (kickErr) {
          logger.warn('[afterKick:customerUnavailableAlert] Worker kick error (non-fatal):', kickErr);
        }
      });
    }
  } catch {
    // outside request scope or after unsupported — daily cron remains fallback
  }
}

/** Ticket #237: record arrival at the customer location (DB clock/tolerance). */
export async function recordCustomerArrival(
  sessionToken: string,
  orderId: string,
  riderId: string,
): Promise<ActionResult<{ arrivalAt: string; arrivalLat: number | null; arrivalLng: number | null }>> {
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  const auth = await authorizeRider(sessionToken, riderId);
  if (!auth.ok) return { success: false, error: auth.error };
  try {
    const { data, error } = await supabaseAdmin.rpc('record_customer_arrival', {
      p_order_id: orderId,
      p_rider_id: riderId,
    });
    if (error) {
      logger.error('[recordCustomerArrival] RPC failed:', error);
      return { success: false, error: 'Could not record arrival. Please try again.' };
    }
    const row = firstRow<{
      result?: string;
      reason?: string | null;
      arrival_at?: string | null;
      arrival_lat?: number | null;
      arrival_lng?: number | null;
    }>(data);
    if (!row || row.result !== 'ok') {
      const reason = row?.reason ?? null;
      return { success: false, error: customerUnavailableRefusalMessage(reason), reason: reason ?? undefined };
    }
    revalidatePath('/rider/dashboard');
    return {
      success: true,
      data: {
        arrivalAt: row.arrival_at ?? '',
        arrivalLat: row.arrival_lat ?? null,
        arrivalLng: row.arrival_lng ?? null,
      },
    };
  } catch (err) {
    logger.error('[recordCustomerArrival] failed:', err);
    return { success: false, error: 'Could not record arrival. Please try again.' };
  }
}

/** Ticket #237: record a call-intent attempt (no telephony side effect). */
export async function recordCustomerCallAttempt(
  sessionToken: string,
  orderId: string,
  riderId: string,
): Promise<ActionResult<{ attemptId: string; sequence: number; attemptedAt: string; attemptCount: number }>> {
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  const auth = await authorizeRider(sessionToken, riderId);
  if (!auth.ok) return { success: false, error: auth.error };
  const orderLimit = rateLimit(`customer_call_order_${orderId}`, 12);
  const riderLimit = rateLimit(`customer_call_rider_${riderId}`, 12);
  if (!orderLimit.allowed || !riderLimit.allowed) {
    return { success: false, error: 'Too many attempts. Try again shortly.' };
  }
  try {
    const { data, error } = await supabaseAdmin.rpc('record_customer_call_attempt', {
      p_order_id: orderId,
      p_rider_id: riderId,
    });
    if (error) {
      logger.error('[recordCustomerCallAttempt] RPC failed:', error);
      return { success: false, error: 'Could not record call attempt. Please try again.' };
    }
    const row = firstRow<{
      result?: string;
      reason?: string | null;
      attempt_id?: string;
      sequence?: number;
      attempted_at?: string;
      attempt_count?: number;
    }>(data);
    if (!row || row.result !== 'recorded') {
      const reason = row?.reason ?? null;
      return { success: false, error: customerUnavailableRefusalMessage(reason), reason: reason ?? undefined };
    }
    revalidatePath('/rider/dashboard');
    return {
      success: true,
      data: {
        attemptId: row.attempt_id ?? '',
        sequence: Number(row.sequence ?? 0),
        attemptedAt: row.attempted_at ?? '',
        attemptCount: Number(row.attempt_count ?? 0),
      },
    };
  } catch (err) {
    logger.error('[recordCustomerCallAttempt] failed:', err);
    return { success: false, error: 'Could not record call attempt. Please try again.' };
  }
}

/** Ticket #238: start (or return existing) 7-minute wait + enqueue urgent alert. */
export async function startCustomerUnavailableWait(
  sessionToken: string,
  orderId: string,
  riderId: string,
): Promise<ActionResult<{
  caseId: string;
  status: string;
  outcome: string | null;
  waitStartedAt: string;
  waitExpiresAt: string;
  declaredAt: string | null;
  resolvedAt: string | null;
  alertStatus: string | null;
  existing: boolean;
}>> {
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  const auth = await authorizeRider(sessionToken, riderId);
  if (!auth.ok) return { success: false, error: auth.error };
  try {
    const { data, error } = await supabaseAdmin.rpc('start_customer_unavailable_wait', {
      p_order_id: orderId,
      p_rider_id: riderId,
    });
    if (error) {
      logger.error('[startCustomerUnavailableWait] RPC failed:', error);
      return { success: false, error: 'Could not start the customer-unavailable wait. Please try again.' };
    }
    const row = firstRow<{
      result?: string;
      reason?: string | null;
      case_id?: string;
      status?: string;
      outcome?: string | null;
      wait_started_at?: string;
      wait_expires_at?: string;
      declared_at?: string | null;
      resolved_at?: string | null;
      alert_status?: string | null;
    }>(data);
    if (!row || (row.result !== 'started' && row.result !== 'existing')) {
      const reason = row?.reason ?? null;
      return { success: false, error: customerUnavailableRefusalMessage(reason), reason: reason ?? undefined };
    }
    if (row.result === 'started') kickWhatsAppOutboxSafe();
    revalidatePath('/rider/dashboard');
    revalidatePath(`/track/order/${orderId}`);
    return {
      success: true,
      data: {
        caseId: row.case_id ?? '',
        status: row.status ?? 'active',
        outcome: row.outcome ?? null,
        waitStartedAt: row.wait_started_at ?? '',
        waitExpiresAt: row.wait_expires_at ?? '',
        declaredAt: row.declared_at ?? null,
        resolvedAt: row.resolved_at ?? null,
        alertStatus: row.alert_status ?? null,
        existing: row.result === 'existing',
      },
    };
  } catch (err) {
    logger.error('[startCustomerUnavailableWait] failed:', err);
    return { success: false, error: 'Could not start the customer-unavailable wait. Please try again.' };
  }
}

/** Ticket #239: validate + upload cropped evidence to the private bucket. */
export async function uploadCustomerUnavailableEvidence(
  formData: FormData,
): Promise<ActionResult<{ caseId: string; evidenceUrl?: string }>> {
  const sessionToken = String(formData.get('sessionToken') ?? '');
  const orderId = String(formData.get('orderId') ?? '');
  const riderId = String(formData.get('riderId') ?? '');
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  const auth = await authorizeRider(sessionToken, riderId);
  if (!auth.ok) return { success: false, error: auth.error };

  const fileEntry = formData.get('file');
  if (!fileEntry || typeof fileEntry === 'string') {
    return { success: false, error: 'No file provided' };
  }
  const file = fileEntry as File;
  if (typeof file.arrayBuffer !== 'function') {
    return { success: false, error: 'No file provided' };
  }
  const declaredType = file.type || '';
  if (
    !CUSTOMER_UNAVAILABLE_EVIDENCE_TYPES.includes(
      declaredType as (typeof CUSTOMER_UNAVAILABLE_EVIDENCE_TYPES)[number],
    )
  ) {
    return { success: false, error: 'Invalid file type. Please upload a JPG, PNG, WebP or AVIF image.' };
  }
  if (file.size <= 0 || file.size > CUSTOMER_UNAVAILABLE_EVIDENCE_MAX_BYTES) {
    return { success: false, error: 'Image too large. Max size is 10MB.' };
  }
  const fileName = file.name || 'evidence.jpg';
  const fileExt = (fileName.split('.').pop() || '').toLowerCase();
  if (!CUSTOMER_UNAVAILABLE_EVIDENCE_EXTENSIONS.includes(fileExt)) {
    return { success: false, error: 'Invalid file extension. Please upload a JPG, PNG, WebP or AVIF image.' };
  }

  let buffer: Buffer;
  try {
    buffer = Buffer.from(await file.arrayBuffer());
  } catch {
    return { success: false, error: 'Could not read image. Please try again.' };
  }
  const detectedType = detectImageType(buffer);
  if (!detectedType) {
    return { success: false, error: 'Invalid image content. Please upload a real JPG, PNG, WebP or AVIF image.' };
  }
  const detectedExt = extensionForImageType(detectedType);

  try {
    const { data: caseRow, error: caseError } = await supabaseAdmin
      .from('customer_unavailable_cases')
      .select('id, rider_id, status')
      .eq('order_id', orderId)
      .maybeSingle();
    if (caseError) {
      logger.error('[uploadCustomerUnavailableEvidence] case read failed:', caseError);
      return { success: false, error: 'Could not upload evidence. Please try again.' };
    }
    if (!caseRow) return { success: false, error: 'Start the customer-unavailable wait first' };
    if ((caseRow as { rider_id?: string }).rider_id !== riderId) {
      return { success: false, error: 'Not your order' };
    }
    if ((caseRow as { status?: string }).status !== 'active') {
      return { success: false, error: 'This customer-unavailable case is already closed' };
    }
    const caseId = (caseRow as { id: string }).id;
    const path = evidenceObjectPath(orderId, caseId, detectedExt, randomUUID());

    const { error: uploadError } = await supabaseAdmin.storage
      .from(CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET)
      .upload(path, buffer, {
        contentType: detectedType,
        cacheControl: '0',
        upsert: false,
      });
    if (uploadError) {
      logger.error('[uploadCustomerUnavailableEvidence] storage upload failed:', uploadError);
      return { success: false, error: 'Upload failed. Please call the restaurant.' };
    }

    const { data: attachData, error: attachError } = await supabaseAdmin.rpc(
      'attach_customer_unavailable_evidence',
      {
        p_order_id: orderId,
        p_rider_id: riderId,
        p_object_path: path,
        p_content_type: detectedType,
        p_size: buffer.length,
      },
    );
    if (attachError) {
      logger.error('[uploadCustomerUnavailableEvidence] attach RPC failed:', attachError);
      await supabaseAdmin.storage.from(CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET).remove([path]).catch(() => {});
      return { success: false, error: 'Upload failed. Please call the restaurant.' };
    }
    const row = firstRow<{ result?: string; reason?: string | null }>(attachData);
    if (!row || row.result !== 'attached') {
      const reason = row?.reason ?? null;
      if (reason !== 'not_assigned' && reason !== 'order_not_active') {
        await supabaseAdmin.storage.from(CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET).remove([path]).catch(() => {});
      }
      return { success: false, error: customerUnavailableRefusalMessage(reason), reason: reason ?? undefined };
    }
    revalidatePath('/rider/dashboard');
    return { success: true, data: { caseId } };
  } catch (err) {
    logger.error('[uploadCustomerUnavailableEvidence] failed:', err);
    return { success: false, error: 'Upload failed. Please call the restaurant.' };
  }
}

async function buildSignedEvidenceUrl(
  path: string | null | undefined,
): Promise<{ url: string | null; expiresIn: number | null }> {
  if (!path) return { url: null, expiresIn: null };
  try {
    const { data, error } = await supabaseAdmin.storage
      .from(CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET)
      .createSignedUrl(path, 60);
    if (error || !data?.signedUrl) {
      logger.warn('[customerUnavailable] signed evidence URL failed:', error);
      return { url: null, expiresIn: null };
    }
    return { url: data.signedUrl, expiresIn: 60 };
  } catch (err) {
    logger.warn('[customerUnavailable] signed evidence URL threw:', err);
    return { url: null, expiresIn: null };
  }
}

/** Ticket #239: short-lived signed evidence URL for the case's rider only. */
export async function getRiderCustomerUnavailableEvidenceUrl(
  sessionToken: string,
  orderId: string,
): Promise<ActionResult<{ url: string; expiresIn: number }>> {
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  const session = await verifyRiderToken(sessionToken);
  if (!session.success || !session.session?.id) {
    return { success: false, error: session.error ?? 'Unauthorized' };
  }
  const { data: caseRow, error } = await supabaseAdmin
    .from('customer_unavailable_cases')
    .select('id, rider_id, evidence_object_path, evidence_purged_at')
    .eq('order_id', orderId)
    .maybeSingle();
  if (error || !caseRow) return { success: false, error: 'Evidence not available' };
  const c = caseRow as {
    id: string;
    rider_id: string;
    evidence_object_path: string | null;
    evidence_purged_at: string | null;
  };
  if (c.rider_id !== session.session.id) return { success: false, error: 'Not authorized' };
  if (!c.evidence_object_path || c.evidence_purged_at) {
    return { success: false, error: 'Evidence not available' };
  }
  const signed = await buildSignedEvidenceUrl(c.evidence_object_path);
  if (!signed.url) return { success: false, error: 'Evidence not available' };
  return { success: true, data: { url: signed.url, expiresIn: signed.expiresIn ?? 60 } };
}

/** Ticket #239: owner review timeline + signed evidence + financial outcome. */
export async function getCustomerUnavailableCaseReview(
  orderId: string,
): Promise<ActionResult<CustomerUnavailableCaseReview>> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error ?? 'Unauthorized' };
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };

  try {
    const { data: orderRaw, error: orderError } = await supabaseAdmin
      .from('orders')
      .select(
        'id, friendly_id, order_status, cancelled_by, cancel_reason, cancellation_stage, cancellation_refund_amount, payment_method, payment_status, refund_status, refunded_amount, total_amount, delivery_fee, rider_id, batch_id, rider_earning, rider_base_pay, rider_return_pay, rider_peak_pay, customer_arrival_at',
      )
      .eq('id', orderId)
      .maybeSingle();
    if (orderError) {
      logger.error('[getCustomerUnavailableCaseReview] order read failed:', orderError);
      return { success: false, error: 'Could not load case review' };
    }
    if (!orderRaw) return { success: false, error: 'Order not found' };
    const order = orderRaw as unknown as Record<string, unknown> & {
      id: string;
      rider_id?: string | null;
      customer_arrival_at?: string | null;
    };

    const { data: caseRaw, error: caseError } = await supabaseAdmin
      .from('customer_unavailable_cases')
      .select('*')
      .eq('order_id', orderId)
      .maybeSingle();
    if (caseError) {
      logger.error('[getCustomerUnavailableCaseReview] case read failed:', caseError);
      return { success: false, error: 'Could not load case review' };
    }
    if (!caseRaw) return { success: false, error: 'No customer-unavailable case for this order' };
    const c = caseRaw as unknown as Record<string, unknown> & {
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
      evidence_purged_at: string | null;
      dispute_status: string;
      dispute_opened_at: string | null;
      dispute_closed_at: string | null;
      return_id: string | null;
    };

    const [attemptsRes, outboxRes, returnRes] = await Promise.all([
      supabaseAdmin
        .from('customer_unavailable_call_attempts')
        .select('sequence, attempted_at')
        .eq('order_id', orderId)
        .order('sequence', { ascending: true }),
      supabaseAdmin
        .from('whatsapp_outbox')
        .select('status, attempts, sent_at, provider_message_id, last_error')
        .eq('order_id', orderId)
        .eq('event_type', CUSTOMER_UNAVAILABLE_ALERT_EVENT)
        .maybeSingle(),
      supabaseAdmin
        .from('order_returns')
        .select('status, return_leg_earning, created_at')
        .eq('order_id', orderId)
        .maybeSingle(),
    ]);

    const attempts: CustomerUnavailableAttemptInfo[] = Array.isArray(attemptsRes.data)
      ? (attemptsRes.data as Array<{ sequence: number; attempted_at: string }>).map((a) => ({
          sequence: Number(a.sequence),
          attempted_at: a.attempted_at,
        }))
      : [];
    const outbox = (outboxRes.data ?? null) as {
      status?: string | null;
      attempts?: number | null;
      sent_at?: string | null;
      provider_message_id?: string | null;
      last_error?: string | null;
    } | null;
    const alertStatus = outbox?.status ?? null;
    const alert = {
      status: alertStatus,
      attempts: Number(outbox?.attempts ?? 0),
      sent_at: outbox?.sent_at ?? null,
      provider_message_id: outbox?.provider_message_id ?? null,
      last_error: outbox?.last_error ?? null,
      state: alertStateFor(alertStatus),
    };

    const signed = await buildSignedEvidenceUrl(
      c.evidence_object_path && !c.evidence_purged_at ? c.evidence_object_path : null,
    );
    const evidence: CustomerUnavailableEvidenceInfo = {
      available: Boolean(c.evidence_object_path) && !c.evidence_purged_at,
      purged: Boolean(c.evidence_purged_at),
      purged_at: c.evidence_purged_at,
      uploaded_at: c.evidence_uploaded_at,
      content_type: c.evidence_content_type,
      size: c.evidence_size != null ? Number(c.evidence_size) : null,
      signed_url: signed.url,
      signed_url_expires_in: signed.expiresIn,
    };

    const ret = (returnRes.data ?? null) as {
      status?: string | null;
      return_leg_earning?: number | string | null;
      created_at?: string | null;
    } | null;

    const timeline: CustomerUnavailableTimelineEvent[] = [];
    if (order.customer_arrival_at) {
      timeline.push({
        key: 'arrival',
        label: 'Arrived at customer location',
        at: order.customer_arrival_at,
      });
    }
    for (const attempt of attempts) {
      timeline.push({
        key: `call_attempt_${attempt.sequence}`,
        label: `Call attempt ${attempt.sequence}`,
        at: attempt.attempted_at,
      });
    }
    timeline.push({ key: 'wait_started', label: 'Wait started', at: c.wait_started_at });
    timeline.push({ key: 'wait_expired', label: 'Wait elapsed', at: c.wait_expires_at });
    if (c.evidence_uploaded_at) {
      timeline.push({ key: 'evidence_uploaded', label: 'Evidence uploaded', at: c.evidence_uploaded_at });
    }
    if (c.declared_at) {
      timeline.push({ key: 'declared', label: 'Declared customer unavailable', at: c.declared_at });
    }
    if (c.resolved_at && c.resolved_at !== c.declared_at) {
      timeline.push({
        key: 'resolved',
        label: c.outcome === 'delivered' ? 'Order delivered — case resolved' : 'Order cancelled — case resolved',
        at: c.resolved_at,
      });
    }
    if (c.evidence_purged_at) {
      timeline.push({ key: 'evidence_purged', label: 'Evidence purged', at: c.evidence_purged_at });
    }
    if (c.dispute_opened_at) {
      timeline.push({ key: 'dispute_opened', label: 'Dispute opened', at: c.dispute_opened_at });
    }
    if (c.dispute_closed_at) {
      timeline.push({ key: 'dispute_closed', label: 'Dispute closed', at: c.dispute_closed_at });
    }
    timeline.sort((a, b) => {
      const aMs = a.at ? Date.parse(a.at) : Number.POSITIVE_INFINITY;
      const bMs = b.at ? Date.parse(b.at) : Number.POSITIVE_INFINITY;
      return aMs - bMs;
    });

    const review: CustomerUnavailableCaseReview = {
      orderId,
      caseId: c.id,
      status: c.status,
      outcome: c.outcome,
      waitStartedAt: c.wait_started_at,
      waitExpiresAt: c.wait_expires_at,
      declaredAt: c.declared_at,
      resolvedAt: c.resolved_at,
      disputeStatus: c.dispute_status,
      disputeOpenedAt: c.dispute_opened_at,
      disputeClosedAt: c.dispute_closed_at,
      attempts,
      alert,
      evidence,
      timeline,
      financial: {
        totalAmount: Number(order.total_amount ?? 0),
        deliveryFee: Number(order.delivery_fee ?? 0),
        refundAmount: Number(order.cancellation_refund_amount ?? 0),
        paymentMethod: (order.payment_method as string | null) ?? null,
        paymentStatus: (order.payment_status as string | null) ?? null,
        refundStatus: (order.refund_status as string | null) ?? null,
        refundedAmount: order.refunded_amount != null ? Number(order.refunded_amount) : null,
        cancellationStage:
          order.cancellation_stage != null ? Number(order.cancellation_stage) : null,
        riderEarning: order.rider_earning != null ? Number(order.rider_earning) : null,
        riderBasePay: order.rider_base_pay != null ? Number(order.rider_base_pay) : null,
        riderReturnPay: order.rider_return_pay != null ? Number(order.rider_return_pay) : null,
        riderPeakPay: order.rider_peak_pay != null ? Number(order.rider_peak_pay) : null,
        returnStatus: ret?.status ?? null,
        returnLegEarning: ret?.return_leg_earning != null ? Number(ret.return_leg_earning) : null,
        returnCreatedAt: ret?.created_at ?? null,
      },
    };
    return { success: true, data: review };
  } catch (err) {
    logger.error('[getCustomerUnavailableCaseReview] failed:', err);
    return { success: false, error: 'Could not load case review' };
  }
}

/** Ticket #239: rider view of their own case status/evidence until purged. */
export async function getRiderCustomerUnavailableCase(
  sessionToken: string,
  orderId: string,
): Promise<ActionResult<CustomerUnavailableCaseView>> {
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  const session = await verifyRiderToken(sessionToken);
  if (!session.success || !session.session?.id) {
    return { success: false, error: session.error ?? 'Unauthorized' };
  }
  const riderId = session.session.id;
  try {
    const { data: caseRaw, error: caseError } = await supabaseAdmin
      .from('customer_unavailable_cases')
      .select('*')
      .eq('order_id', orderId)
      .maybeSingle();
    if (caseError) {
      logger.error('[getRiderCustomerUnavailableCase] case read failed:', caseError);
      return { success: false, error: 'Could not load case' };
    }
    if (!caseRaw) return { success: false, error: 'No customer-unavailable case for this order' };
    const c = caseRaw as unknown as {
      id: string;
      rider_id: string;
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
      evidence_purged_at: string | null;
      dispute_status: string;
      dispute_opened_at: string | null;
      dispute_closed_at: string | null;
    };
    if (c.rider_id !== riderId) return { success: false, error: 'Not authorized' };

    const [attemptsRes, outboxRes] = await Promise.all([
      supabaseAdmin
        .from('customer_unavailable_call_attempts')
        .select('sequence, attempted_at')
        .eq('order_id', orderId)
        .order('sequence', { ascending: true }),
      supabaseAdmin
        .from('whatsapp_outbox')
        .select('status, attempts, sent_at, provider_message_id, last_error')
        .eq('order_id', orderId)
        .eq('event_type', CUSTOMER_UNAVAILABLE_ALERT_EVENT)
        .maybeSingle(),
    ]);
    const attempts: CustomerUnavailableAttemptInfo[] = Array.isArray(attemptsRes.data)
      ? (attemptsRes.data as Array<{ sequence: number; attempted_at: string }>).map((a) => ({
          sequence: Number(a.sequence),
          attempted_at: a.attempted_at,
        }))
      : [];
    const outbox = (outboxRes.data ?? null) as {
      status?: string | null;
      attempts?: number | null;
      sent_at?: string | null;
      provider_message_id?: string | null;
      last_error?: string | null;
    } | null;
    const alertStatus = outbox?.status ?? null;
    const signed = await buildSignedEvidenceUrl(
      c.evidence_object_path && !c.evidence_purged_at ? c.evidence_object_path : null,
    );
    return {
      success: true,
      data: {
        orderId,
        caseId: c.id,
        status: c.status,
        outcome: c.outcome,
        waitStartedAt: c.wait_started_at,
        waitExpiresAt: c.wait_expires_at,
        declaredAt: c.declared_at,
        resolvedAt: c.resolved_at,
        disputeStatus: c.dispute_status,
        disputeOpenedAt: c.dispute_opened_at,
        disputeClosedAt: c.dispute_closed_at,
        attempts,
        alert: {
          status: alertStatus,
          attempts: Number(outbox?.attempts ?? 0),
          sent_at: outbox?.sent_at ?? null,
          provider_message_id: outbox?.provider_message_id ?? null,
          last_error: outbox?.last_error ?? null,
          state: alertStateFor(alertStatus),
        },
        evidence: {
          available: Boolean(c.evidence_object_path) && !c.evidence_purged_at,
          purged: Boolean(c.evidence_purged_at),
          purged_at: c.evidence_purged_at,
          uploaded_at: c.evidence_uploaded_at,
          content_type: c.evidence_content_type,
          size: c.evidence_size != null ? Number(c.evidence_size) : null,
          signed_url: signed.url,
          signed_url_expires_in: signed.expiresIn,
        },
      },
    };
  } catch (err) {
    logger.error('[getRiderCustomerUnavailableCase] failed:', err);
    return { success: false, error: 'Could not load case' };
  }
}

/** Ticket #240: owner opens a dispute (pauses evidence purge). */
export async function openCustomerUnavailableDispute(
  orderId: string,
): Promise<ActionResult<{ disputeStatus: string; disputeOpenedAt: string | null; disputeClosedAt: string | null }>> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error ?? 'Unauthorized' };
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  try {
    const { data, error } = await supabaseAdmin.rpc('set_customer_unavailable_dispute', {
      p_order_id: orderId,
      p_open: true,
    });
    if (error) {
      logger.error('[openCustomerUnavailableDispute] RPC failed:', error);
      return { success: false, error: 'Could not open dispute' };
    }
    const row = firstRow<{
      result?: string;
      reason?: string | null;
      dispute_status?: string;
      dispute_opened_at?: string | null;
      dispute_closed_at?: string | null;
    }>(data);
    if (!row || (row.result !== 'opened' && row.result !== 'existing')) {
      return { success: false, error: customerUnavailableRefusalMessage(row?.reason), reason: row?.reason ?? undefined };
    }
    revalidatePath('/admin/orders');
    revalidatePath('/admin/cancelled-orders');
    return {
      success: true,
      data: {
        disputeStatus: row.dispute_status ?? 'open',
        disputeOpenedAt: row.dispute_opened_at ?? null,
        disputeClosedAt: row.dispute_closed_at ?? null,
      },
    };
  } catch (err) {
    logger.error('[openCustomerUnavailableDispute] failed:', err);
    return { success: false, error: 'Could not open dispute' };
  }
}

/** Ticket #240: owner closes a dispute (restarts 7-day evidence clock). */
export async function closeCustomerUnavailableDispute(
  orderId: string,
): Promise<ActionResult<{ disputeStatus: string; disputeOpenedAt: string | null; disputeClosedAt: string | null }>> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error ?? 'Unauthorized' };
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  try {
    const { data, error } = await supabaseAdmin.rpc('set_customer_unavailable_dispute', {
      p_order_id: orderId,
      p_open: false,
    });
    if (error) {
      logger.error('[closeCustomerUnavailableDispute] RPC failed:', error);
      return { success: false, error: 'Could not close dispute' };
    }
    const row = firstRow<{
      result?: string;
      reason?: string | null;
      dispute_status?: string;
      dispute_opened_at?: string | null;
      dispute_closed_at?: string | null;
    }>(data);
    if (!row || (row.result !== 'closed' && row.result !== 'existing')) {
      return { success: false, error: customerUnavailableRefusalMessage(row?.reason), reason: row?.reason ?? undefined };
    }
    revalidatePath('/admin/orders');
    revalidatePath('/admin/cancelled-orders');
    return {
      success: true,
      data: {
        disputeStatus: row.dispute_status ?? 'closed',
        disputeOpenedAt: row.dispute_opened_at ?? null,
        disputeClosedAt: row.dispute_closed_at ?? null,
      },
    };
  } catch (err) {
    logger.error('[closeCustomerUnavailableDispute] failed:', err);
    return { success: false, error: 'Could not close dispute' };
  }
}

/** Ticket #241: locked atomic declaration reusing stage-3 cancellation. */
export async function declareCustomerUnavailable(
  sessionToken: string,
  orderId: string,
  riderId: string,
): Promise<ActionResult<{
  orderId: string;
  caseId: string;
  alreadyDeclared: boolean;
  declaredAt: string | null;
  refundAmount: number;
  paymentMethod: string | null;
  paymentStatus: string | null;
  cancelledBy: string | null;
  cancellationStage: number | null;
  returnId: string | null;
  returnLegEarning: number | null;
  riderEarning: number | null;
  riderBasePay: number | null;
  riderReturnPay: number | null;
  riderPeakPay: number | null;
  batchId: string | null;
}>> {
  if (!isValidUUID(orderId)) return { success: false, error: 'Invalid order ID' };
  const auth = await authorizeRider(sessionToken, riderId);
  if (!auth.ok) return { success: false, error: auth.error };
  try {
    const { data: orderRow, error: orderError } = await supabaseAdmin
      .from('orders')
      .select('distance_km')
      .eq('id', orderId)
      .maybeSingle();
    if (orderError) {
      logger.error('[declareCustomerUnavailable] order read failed:', orderError);
      return { success: false, error: 'Could not declare. Please try again.' };
    }
    const cancellationFee = await loadCancellationFee();
    let returnLegEarning = 0;
    try {
      const payoutConfig = await getRiderPayoutConfig();
      const distanceKm = Number((orderRow as { distance_km?: number | null } | null)?.distance_km ?? 0);
      returnLegEarning = calculateRiderPayout(distanceKm, payoutConfig);
    } catch (err) {
      logger.warn('[declareCustomerUnavailable] return leg payout fallback to 0:', err);
      returnLegEarning = 0;
    }

    const { data, error } = await supabaseAdmin.rpc('declare_customer_unavailable', {
      p_order_id: orderId,
      p_rider_id: riderId,
      p_cancellation_fee: cancellationFee,
      p_return_leg_earning: returnLegEarning,
    });
    if (error) {
      logger.error('[declareCustomerUnavailable] RPC failed (transaction rolled back):', error);
      return { success: false, error: 'Could not complete the declaration. Your delivery is still active — please try again.' };
    }
    const row = firstRow<{
      result?: string;
      reason?: string | null;
      order_id?: string;
      case_id?: string;
      declared_at?: string | null;
      refund_amount?: number | string | null;
      payment_method?: string | null;
      payment_status?: string | null;
      cancelled_by?: string | null;
      cancellation_stage?: number | null;
      return_id?: string | null;
      return_leg_earning?: number | string | null;
      rider_earning?: number | string | null;
      rider_base_pay?: number | string | null;
      rider_return_pay?: number | string | null;
      rider_peak_pay?: number | string | null;
      batch_id?: string | null;
      should_refund?: boolean | null;
      should_dissolve_batch?: boolean | null;
    }>(data);
    if (!row || (row.result !== 'declared' && row.result !== 'already_declared')) {
      const reason = row?.reason ?? null;
      return { success: false, error: customerUnavailableRefusalMessage(reason), reason: reason ?? undefined };
    }

    const alreadyDeclared = row.result === 'already_declared';
    const warnings: string[] = [];

    if (!alreadyDeclared) {
      const otpRes = await ensureReturnOtp(orderId);
      if (!otpRes.success) logger.warn('[declareCustomerUnavailable] return OTP not issued:', otpRes.error);
    }

    if (row.batch_id && row.should_dissolve_batch) {
      const dissolve = await dissolveBatchForOrder(orderId, row.batch_id);
      if (!dissolve.success) {
        warnings.push('Declaration saved, but the other stop in its batch could not be released — contact support if it stays stuck.');
      }
    }

    const refundOwed =
      !alreadyDeclared
        ? Boolean(row.should_refund)
        : row.payment_status === 'requires_refund';
    if (refundOwed && Number(row.refund_amount ?? 0) > 0) {
      try {
        const refundRes = await executeRefund(orderId, Number(row.refund_amount ?? 0));
        if (!refundRes.success) {
          logger.error('[declareCustomerUnavailable] Immediate refund failed:', refundRes.error);
          warnings.push(`Declaration saved and refund flagged for retry: ${refundRes.error}`);
        }
      } catch (refundErr) {
        logger.error('[declareCustomerUnavailable] Immediate refund threw:', refundErr);
        warnings.push('Declaration saved and refund flagged for retry.');
      }
    }

    revalidatePath('/rider/dashboard');
    revalidatePath('/admin/orders');
    revalidatePath('/admin/cancelled-orders');
    revalidatePath(`/track/order/${orderId}`);

    return {
      success: true,
      ...(warnings.length > 0 ? { warning: warnings.join(' ') } : {}),
      data: {
        orderId: row.order_id ?? orderId,
        caseId: row.case_id ?? '',
        alreadyDeclared,
        declaredAt: row.declared_at ?? null,
        refundAmount: Number(row.refund_amount ?? 0),
        paymentMethod: row.payment_method ?? null,
        paymentStatus: row.payment_status ?? null,
        cancelledBy: row.cancelled_by ?? null,
        cancellationStage: row.cancellation_stage != null ? Number(row.cancellation_stage) : null,
        returnId: row.return_id ?? null,
        returnLegEarning: row.return_leg_earning != null ? Number(row.return_leg_earning) : null,
        riderEarning: row.rider_earning != null ? Number(row.rider_earning) : null,
        riderBasePay: row.rider_base_pay != null ? Number(row.rider_base_pay) : null,
        riderReturnPay: row.rider_return_pay != null ? Number(row.rider_return_pay) : null,
        riderPeakPay: row.rider_peak_pay != null ? Number(row.rider_peak_pay) : null,
        batchId: row.batch_id ?? null,
      },
    };
  } catch (err) {
    logger.error('[declareCustomerUnavailable] failed:', err);
    return { success: false, error: 'Could not complete the declaration. Your delivery is still active — please try again.' };
  }
}

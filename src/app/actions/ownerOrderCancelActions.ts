'use server';

import { revalidatePath } from 'next/cache';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { verifyAdminSession } from '@/lib/auth';
import { isValidUUID } from '@/lib/validation';
import { logger } from '@/lib/logger';
import { round2 } from '@/lib/billMath';
import {
  ORDER_NOT_RELEASED_ERROR,
  isReleasedForOwner,
  resolveCancelStage,
} from '@/lib/cancellation';
import { closePickupCode } from '@/lib/pickupCode';
import { dissolveBatchForOrder } from '@/lib/batchDissolution';
import { executeRefund } from '@/lib/refundExecution';

const OWNER_CANCELLABLE_STATUSES = ['confirmed', 'preparing', 'ready'] as const;
const MIN_REASON_LENGTH = 3;
const MAX_REASON_LENGTH = 500;

interface CancelableOrderRow {
  id: string;
  order_status: string | null;
  payment_status: string | null;
  payment_method: string | null;
  created_at: string | null;
  paid_at: string | null;
  rider_id: string | null;
  total_amount: number | string | null;
  batch_id: string | null;
  razorpay_payment_id: string | null;
  delivered_at: string | null;
  restaurant_id: string | null;
  cancellation_refund_amount: number | null;
}

interface UpdatedOrderRow {
  id: string;
  order_status: string | null;
  cancelled_by: string | null;
  cancellation_stage: number | null;
  cancellation_refund_amount: number | null;
  payment_status: string | null;
  razorpay_payment_id: string | null;
  batch_id?: string | null;
}

type CancelOrderByOwnerResult =
  | {
      success: true;
      warning?: string;
      data: {
        id: string;
        order_status: string;
        cancelled_by: string;
        cancellation_stage: number;
        cancellation_refund_amount: number;
      };
    }
  | { success: false; error: string };

/**
 * Owner-initiated cancellation from an active order card.
 *
 * Full customer refund for captured online payments (no fee or delivery-fee
 * retention), no refund for COD, and frozen rider payouts are left untouched.
 * Unlike customer cancels after pickup, no return record, OTP, or penalty is
 * created — the restaurant accepts the loss on its own cancel.
 */
export async function cancelOrderByOwner(
  orderId: string,
  reason: string,
): Promise<CancelOrderByOwnerResult> {
  try {
    const auth = await verifyAdminSession();
    if (!auth.success) {
      return { success: false, error: auth.error ?? 'Unauthorized' };
    }

    if (!isValidUUID(orderId)) {
      return { success: false, error: 'Invalid order ID' };
    }

    const trimmedReason = typeof reason === 'string' ? reason.trim() : '';
    if (trimmedReason.length < MIN_REASON_LENGTH) {
      return {
        success: false,
        error: `Cancellation reason must be at least ${MIN_REASON_LENGTH} characters`,
      };
    }
    if (trimmedReason.length > MAX_REASON_LENGTH) {
      return {
        success: false,
        error: `Cancellation reason is too long (max ${MAX_REASON_LENGTH} characters)`,
      };
    }

    const { data: orderData, error: fetchError } = await supabaseAdmin
      .from('orders')
      .select(
        'id, order_status, payment_status, payment_method, created_at, paid_at, rider_id, total_amount, batch_id, razorpay_payment_id, delivered_at, restaurant_id, cancellation_refund_amount',
      )
      .eq('id', orderId)
      .single();

    const order = orderData as unknown as CancelableOrderRow | null;
    if (fetchError || !order) {
      return { success: false, error: 'Order not found' };
    }

    if (
      !order.order_status ||
      !(OWNER_CANCELLABLE_STATUSES as readonly string[]).includes(order.order_status)
    ) {
      return { success: false, error: 'This order can no longer be cancelled.' };
    }

    if (order.delivered_at) {
      return {
        success: false,
        error: 'This order has already been delivered and cannot be cancelled.',
      };
    }

    if (order.order_status === 'confirmed' && !isReleasedForOwner(order)) {
      return { success: false, error: ORDER_NOT_RELEASED_ERROR };
    }

    const resolvedStage = resolveCancelStage({
      orderStatus: order.order_status,
      riderId: order.rider_id ?? null,
      createdAt: order.created_at ?? null,
      paidAt: order.paid_at ?? null,
      paymentMethod: order.payment_method ?? null,
    });
    // Owner cancels begin after the customer's free window; never record the
    // customer stage-0 state even if a preparing/ready row has a fresh anchor.
    const stage = resolvedStage === 0 ? 1 : resolvedStage;

    const isOnline = order.payment_method !== 'cod';
    const moneyCaptured =
      order.payment_status === 'paid' ||
      (order.payment_status === 'pending' && Boolean(order.razorpay_payment_id));
    const refundEntitlement = isOnline ? round2(Number(order.total_amount) || 0) : 0;
    const refundAmountAtRead =
      isOnline && moneyCaptured && refundEntitlement > 0 ? refundEntitlement : 0;

    const updatePayload: Record<string, unknown> = {
      order_status: 'cancelled',
      cancelled_by: 'owner',
      cancel_reason: trimmedReason,
      delivered_at: null,
      cancellation_stage: stage,
      cancellation_refund_amount: refundAmountAtRead,
    };
    if (refundAmountAtRead > 0) {
      updatePayload.payment_status = 'requires_refund';
    }

    let guarded = supabaseAdmin
      .from('orders')
      .update(updatePayload)
      .eq('id', orderId)
      .eq('order_status', order.order_status);
    guarded =
      order.rider_id == null
        ? guarded.is('rider_id', null)
        : guarded.eq('rider_id', order.rider_id);

    const { data: updatedData, error: updateError } = await guarded
      .select(
        'id, order_status, cancelled_by, cancellation_stage, cancellation_refund_amount, payment_status, razorpay_payment_id, batch_id',
      )
      .single();

    const updatedOrder = updatedData as unknown as UpdatedOrderRow | null;
    if (updateError && updateError.code !== 'PGRST116') {
      logger.error(`[cancelOrderByOwner] FAILURE: DB update failed for order ${orderId}:`, updateError);
      return { success: false, error: updateError.message };
    }
    if (updateError || !updatedOrder) {
      logger.warn(
        `[cancelOrderByOwner] FAILURE: Order ${orderId} status or rider changed concurrently — cancel refused.`,
      );
      return { success: false, error: 'Order status changed concurrently — please refresh.' };
    }

    // A payment can be captured between the SELECT above and the guarded UPDATE.
    // Reconcile refund entitlement against the authoritative post-update row so
    // a late capture is flagged and refunded instead of becoming a settled row
    // with a zero refund.
    const paymentStatusAfter = updatedOrder.payment_status;
    const moneyCapturedAfter =
      paymentStatusAfter === 'paid' ||
      paymentStatusAfter === 'requires_refund' ||
      paymentStatusAfter === 'refund_processing' ||
      (paymentStatusAfter === 'pending' && Boolean(updatedOrder.razorpay_payment_id));
    let refundAmount = refundAmountAtRead;
    if (isOnline && refundEntitlement > 0 && moneyCapturedAfter) {
      refundAmount = refundEntitlement;
    }

    let flagFailed = false;
    if (isOnline && refundAmount > 0) {
      const patch: Record<string, unknown> = {};
      if (refundAmount !== refundAmountAtRead) {
        patch.cancellation_refund_amount = refundAmount;
      }
      const guardStatus =
        paymentStatusAfter === 'paid'
          ? 'paid'
          : paymentStatusAfter === 'pending' && updatedOrder.razorpay_payment_id
            ? 'pending'
            : null;
      if (guardStatus) {
        patch.payment_status = 'requires_refund';
      }
      if (Object.keys(patch).length > 0) {
        let flagQuery = supabaseAdmin.from('orders').update(patch).eq('id', orderId);
        if (guardStatus) flagQuery = flagQuery.eq('payment_status', guardStatus);
        const { error: flagError } = await flagQuery;
        if (flagError) {
          flagFailed = true;
          logger.error(
            `[cancelOrderByOwner] FAILURE: could not reconcile refund state for order ${orderId}:`,
            flagError,
          );
        }
      }
    }

    void closePickupCode(orderId, 'cancelled', 'owner');

    let batchCleanupWarning: string | undefined;
    const batchIdAfterCancel =
      'batch_id' in updatedOrder ? updatedOrder.batch_id : order.batch_id;
    if (batchIdAfterCancel) {
      const dissolve = await dissolveBatchForOrder(orderId, batchIdAfterCancel);
      if (!dissolve.success) {
        batchCleanupWarning =
          'Order cancelled, but the other stop in its batch could not be released — contact support if it stays stuck.';
      }
    }

    const warnings: string[] = [];
    if (batchCleanupWarning) warnings.push(batchCleanupWarning);

    if (isOnline && moneyCapturedAfter && refundAmount > 0) {
      try {
        const refundRes = await executeRefund(orderId, refundAmount);
        if (!refundRes.success) {
          logger.error(`[cancelOrderByOwner] Immediate refund failed for order ${orderId}:`, refundRes.error);
          warnings.push(
            flagFailed
              ? 'Order cancelled but the refund queue could not be updated — please contact support.'
              : `Order cancelled and refund flagged for retry: ${refundRes.error}`,
          );
        }
      } catch (refundErr) {
        logger.error(`[cancelOrderByOwner] Immediate refund threw for order ${orderId}:`, refundErr);
        warnings.push(
          flagFailed
            ? 'Order cancelled but the refund queue could not be updated — please contact support.'
            : 'Order cancelled and refund flagged for retry.',
        );
      }
    } else {
      logger.log(
        `[cancelOrderByOwner] no-money cancel order=${orderId} stage=${stage} method=${order.payment_method} amount=${refundAmount}`,
      );
    }

    const warning = warnings.length > 0 ? warnings.join(' ') : undefined;

    revalidatePath('/admin/orders');
    revalidatePath('/admin/cancelled-orders');

    return {
      success: true,
      ...(warning ? { warning } : {}),
      data: {
        id: updatedOrder.id ?? orderId,
        order_status: updatedOrder.order_status ?? 'cancelled',
        cancelled_by: updatedOrder.cancelled_by ?? 'owner',
        cancellation_stage: stage,
        cancellation_refund_amount: refundAmount,
      },
    };
  } catch (err) {
    logger.error('[cancelOrderByOwner] CRITICAL ERROR:', err);
    return { success: false, error: 'Internal Server Error' };
  }
}

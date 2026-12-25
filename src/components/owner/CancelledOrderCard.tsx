'use client';

import { useState } from 'react';
import { Bike, ChevronDown, FileText, User, X } from 'lucide-react';
import type { CancelledOrder, CancelledReturn } from '@/lib/cancelledOrdersRead';
import { formatFriendlyId } from '@/lib/formatFriendlyId';
import { formatDateTime } from '@/lib/weekRange';
import ReturnOtpPanel from './ReturnOtpPanel';
import ReturnControl from './ReturnControl';

interface CancelledOrderCardProps {
  order: CancelledOrder;
  returnRow?: CancelledReturn;
  highlighted?: boolean;
  onReturnResolved?: () => void;
}

const CANCELLED_BY_LABELS: Record<string, string> = {
  customer: 'Customer cancelled',
  customer_unreachable: 'Customer unreachable',
  owner: 'Restaurant cancelled',
  admin: 'Admin cancelled',
  auto: 'Auto-cancelled (timeout)',
};

export function getCancelledSourceLabel(cancelledBy: string | null | undefined): string {
  if (!cancelledBy) return 'Cancelled';
  return CANCELLED_BY_LABELS[cancelledBy] ?? 'Cancelled';
}

/**
 * Payment/refund footer line for a cancelled card. Uses `Paid online` /
 * `COD` only — never guesses UPI or card — and labels every refund state
 * honestly.
 */
export function formatRefundFooter(order: Pick<
  CancelledOrder,
  | 'payment_method'
  | 'payment_status'
  | 'refund_status'
  | 'refunded_amount'
  | 'cancellation_refund_amount'
>): string {
  if (order.payment_method === 'cod') {
    return 'NO REFUND DUE (COD)';
  }

  const owed = Number(order.cancellation_refund_amount ?? 0);
  const refunded = Number(order.refunded_amount ?? 0);
  const paymentStatus = (order.payment_status ?? '').toLowerCase();
  const refundStatus = (order.refund_status ?? '').toLowerCase();

  if (paymentStatus === 'refunded' || refundStatus === 'refunded') {
    const settled = refunded > 0 ? refunded : owed;
    return `REFUNDED (₹${settled}) • Paid online`;
  }

  if (refundStatus === 'failed' || paymentStatus === 'refund_failed') {
    return `REFUND FAILED (₹${owed}) • Paid online`;
  }

  if (paymentStatus === 'refund_processing' || refundStatus === 'processing') {
    return `REFUND PROCESSING (₹${owed}) • Paid online`;
  }

  const owesRefund =
    owed > 0 ||
    paymentStatus === 'requires_refund' ||
    paymentStatus === 'paid' ||
    refundStatus === 'pending' ||
    refundStatus === 'requires_refund';
  if (owesRefund) {
    return `REFUND QUEUED (₹${owed}) • Paid online`;
  }

  if (paymentStatus === 'pending' || paymentStatus === 'failed') {
    return 'NO REFUND DUE • Online payment not captured';
  }

  return 'NO REFUND DUE • Paid online';
}

export default function CancelledOrderCard({
  order,
  returnRow,
  highlighted = false,
  onReturnResolved,
}: CancelledOrderCardProps) {
  const isCase1 = returnRow?.status === 'pending';
  const [detailsOpen, setDetailsOpen] = useState(isCase1 || highlighted);
  const [sourceOpen, setSourceOpen] = useState(isCase1 || highlighted);

  const riderName = order.riders?.name || 'Rider';
  const riderPhone = order.riders?.phone || order.rider_phone || '—';
  const refundFooter = formatRefundFooter(order);
  const cancelSource = getCancelledSourceLabel(order.cancelled_by);
  const cancelReason = order.cancel_reason?.trim() || 'No reason provided';
  const placedAt = formatDateTime(order.created_at);

  return (
    <div
      data-testid="cancelled-order-card"
      data-order-id={order.id}
      data-friendly-id={order.friendly_id ?? ''}
      data-highlighted={highlighted ? 'true' : 'false'}
      data-case={isCase1 ? '1' : '2'}
      className={`scroll-m-28 rounded-2xl overflow-hidden border bg-white shadow-sm transition-all ${
        highlighted
          ? 'border-[#E61D49] bg-rose-50/30 ring-2 ring-[#E61D49]'
          : 'border-slate-200/80'
      }`}
    >
      {/* Maroon header band */}
      <div className="bg-order-band-cancelled px-4 py-3.5 text-white">
        <div className="flex items-start justify-between gap-2">
          <span className="font-mono font-extrabold text-base tracking-tight min-w-0">
            {formatFriendlyId(order.friendly_id, order.id)}
            <span className="ml-2 font-sans text-xs font-bold uppercase tracking-[0.12em] text-white/95">
              • CANCELLED
            </span>
          </span>
          <span
            data-testid="cancelled-status-pill"
            className="px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide shrink-0 bg-[#F6D9DE] text-[#8E1F3D]"
          >
            {isCase1 ? 'RETURN PENDING' : 'CANCELLED'}
          </span>
        </div>
        <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-white/90">
          <span className="font-medium">{order.customer_name}</span>
          {placedAt && <span>Placed {placedAt}</span>}
        </div>
      </div>

      <div className="p-4 space-y-3">
        {/* Order details accordion */}
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <button
            type="button"
            aria-expanded={detailsOpen}
            onClick={() => setDetailsOpen((prev) => !prev)}
            className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-semibold text-order-ink"
          >
            <span className="flex items-center gap-2 min-w-0">
              <FileText size={15} className="shrink-0 text-slate-400" />
              <span>Order details</span>
            </span>
            <span className="flex items-center gap-2 shrink-0">
              <span className="font-mono font-bold tabular-nums text-order-ink">
                ₹{Number(order.total_amount ?? 0)}
              </span>
              <ChevronDown
                size={14}
                className={`text-slate-400 transition-transform ${detailsOpen ? 'rotate-180' : ''}`}
              />
            </span>
          </button>
          {detailsOpen && (
            <div className="border-t border-slate-200 px-3.5 py-2.5 space-y-2 text-xs text-order-ink">
              <div className="flex flex-wrap items-center gap-1.5">
                <User size={13} className="shrink-0 text-slate-400" />
                <span>
                  {order.customer_name}
                  {order.customer_phone ? ` • ${order.customer_phone}` : ''}
                </span>
              </div>
              <div className="flex items-start gap-1.5">
                <span className="mt-0.5 shrink-0 text-slate-400" aria-hidden="true">
                  &#9679;
                </span>
                <span className="break-words">{order.delivery_address}</span>
              </div>
              {order.items.length > 0 && (
                <ul className="space-y-1">
                  {order.items.map((item) => {
                    const unitPrice = item.price ?? item.price_at_order;
                    const linePrice =
                      typeof unitPrice === 'number' && Number.isFinite(unitPrice)
                        ? unitPrice * item.quantity
                        : null;
                    return (
                      <li
                        key={item.id ?? `${item.name}-${item.quantity}`}
                        className="flex items-center justify-between gap-2"
                      >
                        <span className="min-w-0 break-words">
                          {item.quantity}x {item.name}
                        </span>
                        {linePrice !== null && (
                          <span className="font-medium tabular-nums shrink-0">₹{linePrice}</span>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              <div className="flex items-center justify-end gap-2 border-t border-slate-200 pt-2 font-bold">
                <span>Total: ₹{Number(order.total_amount ?? 0)}</span>
              </div>
            </div>
          )}
        </div>

        {/* Cancel Source & Reason accordion */}
        <div className="rounded-xl border border-slate-200 bg-white overflow-hidden">
          <button
            type="button"
            aria-expanded={sourceOpen}
            onClick={() => setSourceOpen((prev) => !prev)}
            className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-semibold text-order-ink"
          >
            <span className="flex items-center gap-2 min-w-0">
              <X size={15} className="shrink-0 text-slate-400" />
              <span>Cancel Source &amp; Reason</span>
            </span>
            <ChevronDown
              size={14}
              className={`shrink-0 text-slate-400 transition-transform ${
                sourceOpen ? 'rotate-180' : ''
              }`}
            />
          </button>
          {sourceOpen && (
            <div className="border-t border-slate-200 px-3.5 py-2.5 space-y-1.5 text-xs text-order-ink">
              <div>
                <span className="font-semibold">Source: </span>
                {cancelSource}
              </div>
              <div>
                <span className="font-semibold">Reason: </span>
                {order.cancel_reason?.trim() ? (
                  <span>{cancelReason}</span>
                ) : (
                  <span className="text-order-muted">{cancelReason}</span>
                )}
              </div>
            </div>
          )}
        </div>

        {isCase1 && (
          <>
            <div
              data-testid="cancelled-rider-status"
              className="rounded-xl border border-[#F2D6B8] bg-[#FBF4EC] px-3.5 py-2.5 text-xs text-order-ink"
            >
              <p className="font-semibold text-[#B04113]">Rider Status</p>
              <p className="mt-0.5 flex items-start gap-1.5 font-medium text-[#7A3A18]">
                <Bike size={14} className="shrink-0 mt-0.5" />
                <span className="min-w-0 break-words">
                  Rider: {riderName} ({riderPhone}) • Returning items
                </span>
              </p>
            </div>
            <ReturnControl
              orderId={order.id}
              maxPenalty={Number(order.cancellation_refund_amount ?? 0)}
              returnCreatedAt={returnRow?.created_at ?? null}
              codeSlot={<ReturnOtpPanel orderId={order.id} />}
              onDone={onReturnResolved}
              onOpenPenalty={() => {
                setDetailsOpen(false);
                setSourceOpen(false);
              }}
            />
          </>
        )}
      </div>

      {/* Payment/refund footer band */}
      <div
        data-testid="cancelled-refund-footer"
        className="bg-order-band-cancelled px-4 py-3 text-[11px] font-bold uppercase tracking-wide text-white"
      >
        PAYMENT STATUS: {refundFooter}
      </div>
    </div>
  );
}

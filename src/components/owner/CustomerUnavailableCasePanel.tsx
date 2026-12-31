'use client';

import { useEffect, useState } from 'react';
import { AlertTriangle, ShieldAlert, Clock, Image as ImageIcon } from 'lucide-react';
import {
  getCustomerUnavailableCaseReview,
  openCustomerUnavailableDispute,
  closeCustomerUnavailableDispute,
} from '@/app/actions/customerUnavailableActions';
import type { CustomerUnavailableCaseReview } from '@/lib/customerUnavailable';

interface CustomerUnavailableCasePanelProps {
  orderId: string;
}

function fmt(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('en-IN', {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: 'Asia/Kolkata',
  });
}

export default function CustomerUnavailableCasePanel({ orderId }: CustomerUnavailableCasePanelProps) {
  const [review, setReview] = useState<CustomerUnavailableCaseReview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'open' | 'close' | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await getCustomerUnavailableCaseReview(orderId);
        if (!active) return;
        if (res.success && res.data) {
          setReview(res.data);
        } else {
          setError(res.error || 'Could not load customer-unavailable case');
        }
      } catch {
        if (active) setError('Could not load customer-unavailable case');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
    };
  }, [orderId]);

  const handleDispute = async (open: boolean) => {
    if (busy) return;
    setBusy(open ? 'open' : 'close');
    setActionError(null);
    try {
      const res = open
        ? await openCustomerUnavailableDispute(orderId)
        : await closeCustomerUnavailableDispute(orderId);
      if (!res.success || !res.data) {
        setActionError(res.error || 'Could not update dispute');
        return;
      }
      setReview((prev) =>
        prev
          ? {
              ...prev,
              disputeStatus: res.data!.disputeStatus,
              disputeOpenedAt: res.data!.disputeOpenedAt,
              disputeClosedAt: res.data!.disputeClosedAt,
            }
          : prev,
      );
    } catch {
      setActionError('Could not update dispute');
    } finally {
      setBusy(null);
    }
  };

  if (loading) {
    return (
      <div data-testid="customer-unavailable-case-panel" className="mt-3 text-xs text-order-muted">
        Loading customer-unavailable case…
      </div>
    );
  }

  if (error || !review) {
    return (
      <div
        data-testid="customer-unavailable-case-panel"
        className="mt-3 rounded-lg border border-order-panel-border bg-white p-3 text-xs text-order-muted"
      >
        {error || 'No customer-unavailable case for this order.'}
      </div>
    );
  }

  const fin = review.financial;
  const disputeOpen = review.disputeStatus === 'open';

  return (
    <div
      data-testid="customer-unavailable-case-panel"
      className="mt-3 rounded-lg border border-order-panel-border bg-white overflow-hidden"
    >
      <div className="flex items-center justify-between gap-2 px-3.5 py-3 border-b border-order-panel-border">
        <span className="flex items-center gap-2 text-sm font-semibold text-order-detail">
          <AlertTriangle size={16} className="text-[#E61D49]" />
          Customer unavailable case
        </span>
        <span
          data-testid="cu-case-status"
          className="px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide bg-[#F6D9DE] text-[#8E1F3D]"
        >
          {review.status} · {review.outcome ?? 'pending'}
        </span>
      </div>

      <div className="px-3.5 py-3 space-y-3 text-xs text-order-detail">
        <div className="space-y-1">
          <p className="font-semibold flex items-center gap-1.5">
            <Clock size={13} /> Timeline
          </p>
          <ul data-testid="cu-timeline" className="space-y-1">
            {review.timeline.map((event) => (
              <li
                key={event.key}
                data-testid={`cu-timeline-${event.key}`}
                className="flex items-center justify-between gap-2"
              >
                <span>{event.label}</span>
                <span className="tabular-nums text-order-muted">{fmt(event.at)}</span>
              </li>
            ))}
          </ul>
        </div>

        <div className="rounded-md bg-order-panel-bg/40 px-2.5 py-2 space-y-1">
          <div className="flex justify-between gap-2">
            <span className="font-semibold">Call attempts</span>
            <span data-testid="cu-attempt-count">{review.attempts.length}</span>
          </div>
          {review.attempts.length > 0 && (
            <ul data-testid="cu-attempt-times" className="text-[11px] text-order-muted space-y-0.5">
              {review.attempts.map((a) => (
                <li key={a.sequence} className="flex justify-between gap-2">
                  <span>Attempt {a.sequence}</span>
                  <span className="tabular-nums">{fmt(a.attempted_at)}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="flex justify-between gap-2">
            <span className="font-semibold">Wait start</span>
            <span data-testid="cu-wait-start" className="tabular-nums">{fmt(review.waitStartedAt)}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="font-semibold">Wait ends</span>
            <span data-testid="cu-wait-expires" className="tabular-nums">{fmt(review.waitExpiresAt)}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="font-semibold">Declared</span>
            <span data-testid="cu-declared-at" className="tabular-nums">{fmt(review.declaredAt)}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="font-semibold">Resolved</span>
            <span data-testid="cu-resolved-at" className="tabular-nums">{fmt(review.resolvedAt)}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span className="font-semibold">Restaurant alert</span>
            <span data-testid="cu-alert-status">
              {review.alert.state === 'sent'
                ? 'Sent'
                : review.alert.state === 'queued'
                  ? `Queued (attempts: ${review.alert.attempts})`
                  : `Not sent${review.alert.last_error ? ` — ${review.alert.last_error}` : ''}`}
            </span>
          </div>
        </div>

        <div data-testid="cu-evidence" className="space-y-1">
          <p className="font-semibold flex items-center gap-1.5">
            <ImageIcon size={13} /> Evidence
          </p>
          {review.evidence.available && review.evidence.signed_url ? (
            <a
              href={review.evidence.signed_url}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="cu-evidence-link"
              className="text-[#8E1F3D] font-bold underline"
            >
              View evidence screenshot (signed link expires in {review.evidence.signed_url_expires_in ?? 60}s)
            </a>
          ) : review.evidence.purged ? (
            <p data-testid="cu-evidence-purged" className="text-order-muted">
              Evidence purged on {fmt(review.evidence.purged_at)}
            </p>
          ) : (
            <p data-testid="cu-evidence-none" className="text-order-muted">
              No evidence uploaded
            </p>
          )}
        </div>

        <div data-testid="cu-financial" className="rounded-md bg-order-panel-bg/40 px-2.5 py-2 space-y-1">
          <p className="font-semibold">Financial outcome</p>
          <div className="flex justify-between gap-2">
            <span>Order total</span>
            <span data-testid="cu-total-amount">₹{fin.totalAmount}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Refund entitlement</span>
            <span data-testid="cu-refund-amount">₹{fin.refundAmount}</span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Payment</span>
            <span data-testid="cu-payment-status">
              {fin.paymentMethod ?? '—'} · {fin.paymentStatus ?? '—'}
              {fin.refundStatus ? ` · refund ${fin.refundStatus}` : ''}
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Rider payout (base / return / peak)</span>
            <span data-testid="cu-rider-payout">
              ₹{fin.riderEarning ?? 0} (₹{fin.riderBasePay ?? 0} / ₹{fin.riderReturnPay ?? 0} / ₹{fin.riderPeakPay ?? 0})
            </span>
          </div>
          <div className="flex justify-between gap-2">
            <span>Return</span>
            <span data-testid="cu-return-outcome">
              {fin.returnStatus ?? 'none'}
              {fin.returnLegEarning != null ? ` · return pay ₹${fin.returnLegEarning}` : ''}
            </span>
          </div>
        </div>

        <div className="space-y-2 border-t border-order-panel-border pt-2">
          <div className="flex items-center justify-between gap-2">
            <span className="font-semibold flex items-center gap-1.5">
              <ShieldAlert size={13} /> Dispute
            </span>
            <span data-testid="cu-dispute-status" className="uppercase font-semibold">
              {review.disputeStatus}
            </span>
          </div>
          {review.disputeOpenedAt && (
            <p className="text-[11px] text-order-muted">Opened: {fmt(review.disputeOpenedAt)}</p>
          )}
          {review.disputeClosedAt && (
            <p className="text-[11px] text-order-muted">Closed: {fmt(review.disputeClosedAt)}</p>
          )}
          {disputeOpen ? (
            <button
              type="button"
              data-testid="cu-dispute-close-btn"
              onClick={() => void handleDispute(false)}
              disabled={busy !== null}
              className="w-full py-2 rounded-md border border-order-panel-border text-xs font-semibold disabled:opacity-50"
            >
              {busy === 'close' ? 'Closing dispute…' : 'Close dispute'}
            </button>
          ) : (
            <button
              type="button"
              data-testid="cu-dispute-open-btn"
              onClick={() => void handleDispute(true)}
              disabled={busy !== null}
              className="w-full py-2 rounded-md border border-order-panel-border text-xs font-semibold disabled:opacity-50"
            >
              {busy === 'open' ? 'Opening dispute…' : 'Open dispute'}
            </button>
          )}
          {actionError && (
            <p role="alert" data-testid="cu-dispute-error" className="text-[11px] text-red-600">
              {actionError}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}

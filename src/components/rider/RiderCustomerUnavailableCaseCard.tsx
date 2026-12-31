'use client';

import { useEffect, useState } from 'react';
import { getRiderCustomerUnavailableCase } from '@/app/actions/customerUnavailableActions';
import type { CustomerUnavailableCaseView } from '@/lib/customerUnavailable';

interface RiderCustomerUnavailableCaseCardProps {
  orderId: string;
  sessionToken: string;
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

/**
 * Ticket #239: the rider can see their own case status, alert state and
 * evidence (short-lived signed URL) until the evidence is purged.
 */
export default function RiderCustomerUnavailableCaseCard({
  orderId,
  sessionToken,
}: RiderCustomerUnavailableCaseCardProps) {
  const [view, setView] = useState<CustomerUnavailableCaseView | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const res = await getRiderCustomerUnavailableCase(sessionToken, orderId);
        if (!active) return;
        if (res.success && res.data) {
          setView(res.data);
        } else {
          setError(res.error || 'Case unavailable');
        }
      } catch {
        if (active) setError('Case unavailable');
      }
    })();
    return () => {
      active = false;
    };
  }, [orderId, sessionToken]);

  if (error || !view) return null;

  const alertLabel =
    view.alert.state === 'sent'
      ? 'Restaurant alert sent'
      : view.alert.state === 'queued'
        ? 'Restaurant alert queued'
        : 'Alert not sent';

  return (
    <div
      data-testid={`rider-case-card-${orderId}`}
      className="mt-4 rounded-xl bg-[#252525] border border-[#363636] p-4 space-y-2 text-xs"
    >
      <div className="flex items-center justify-between">
        <span className="text-[#9C9C9C] font-medium">Customer unavailable case</span>
        <span data-testid={`rider-case-status-${orderId}`} className="text-white font-bold uppercase">
          {view.status}
        </span>
      </div>
      <div className="flex items-center justify-between">
        <span className="text-[#9C9C9C] font-medium">Call attempts</span>
        <span data-testid={`rider-case-attempts-${orderId}`} className="text-white">
          {view.attempts.length}
        </span>
      </div>
      <div className="flex items-center justify-between">
        <span className="text-[#9C9C9C] font-medium">Alert</span>
        <span data-testid={`rider-case-alert-${orderId}`} className="text-white">
          {alertLabel}
        </span>
      </div>
      <div className="flex items-center justify-between">
        <span className="text-[#9C9C9C] font-medium">Wait ended</span>
        <span className="text-white">{fmt(view.waitExpiresAt)}</span>
      </div>
      {view.declaredAt && (
        <div className="flex items-center justify-between">
          <span className="text-[#9C9C9C] font-medium">Declared</span>
          <span data-testid={`rider-case-declared-${orderId}`} className="text-white">
            {fmt(view.declaredAt)}
          </span>
        </div>
      )}
      <div data-testid={`rider-case-evidence-${orderId}`} className="pt-1">
        {view.evidence.available && view.evidence.signed_url ? (
          <a
            href={view.evidence.signed_url}
            target="_blank"
            rel="noopener noreferrer"
            data-testid={`rider-case-evidence-link-${orderId}`}
            className="text-[#3AB757] font-bold underline"
          >
            View uploaded evidence
          </a>
        ) : view.evidence.purged ? (
          <span className="text-[#9C9C9C]">Evidence purged after retention period</span>
        ) : (
          <span className="text-[#9C9C9C]">No evidence uploaded</span>
        )}
      </div>
      {view.disputeStatus && view.disputeStatus !== 'none' && (
        <div className="flex items-center justify-between">
          <span className="text-[#9C9C9C] font-medium">Dispute</span>
          <span data-testid={`rider-case-dispute-${orderId}`} className="text-white uppercase">
            {view.disputeStatus}
          </span>
        </div>
      )}
    </div>
  );
}

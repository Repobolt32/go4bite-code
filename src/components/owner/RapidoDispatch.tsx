'use client';

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Bike, Send, X } from 'lucide-react';
import { restaurant } from '../../../config/restaurant';
import { createRapidoDropUrl } from '@/app/actions/rapidoDropActions';

export interface RapidoDispatchProps {
  orderId: string;
  friendlyId: string | null;
  customerName: string;
  customerPhone: string;
  orderStatus: string;
  riderId: string | null;
  isRapidoBooked: boolean;
  updating: boolean;
  onBookRapido?: (orderId: string) => Promise<{ success: boolean; error?: string }>;
  onUnbookRapido?: (orderId: string) => Promise<{ success: boolean; error?: string }>;
}

export function buildTrackingWaUrl(phone: string, name: string, trackingLink: string): string {
  const text = encodeURIComponent(
    `Hi ${name}! 🛵 Your ${restaurant.name} order is on the way.\nTrack here: ${trackingLink}`
  );
  return `https://wa.me/91${phone}?text=${text}`;
}

function RapidoPanel({
  orderId,
  eligible,
  customerName,
  customerPhone,
  onClose,
}: {
  orderId: string;
  eligible: boolean;
  customerName: string;
  customerPhone: string;
  onClose: () => void;
}) {
  const [dropUrl, setDropUrl] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [mintError, setMintError] = useState<string | null>(null);
  const [mintTick, setMintTick] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  const [showTracking, setShowTracking] = useState(false);
  const [trackingLink, setTrackingLink] = useState('');

  useEffect(() => {
    if (!eligible) return;
    let active = true;
    setStatus('loading');
    setMintError(null);
    setQrDataUrl(null);
    setDropUrl(null);
    setExpiresAt(null);

    const mint = async () => {
      try {
        const res = await createRapidoDropUrl(orderId);
        if (!active) return;
        if (!res.success || !res.data?.url) {
          setStatus('error');
          setMintError(res.error || 'Could not create the Rapido drop link.');
          return;
        }
        setDropUrl(res.data.url);
        setExpiresAt(res.data.expiresAt ?? null);
        const qr = await QRCode.toDataURL(res.data.url, {
          margin: 1,
          width: 220,
          errorCorrectionLevel: 'M',
        });
        if (!active) return;
        setQrDataUrl(qr);
        setStatus('ready');
      } catch {
        if (!active) return;
        setStatus('error');
        setMintError('Could not create the Rapido drop link.');
      }
    };

    void mint();
    return () => {
      active = false;
    };
  }, [eligible, orderId, mintTick]);

  useEffect(() => {
    if (!expiresAt) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [expiresAt]);

  const expiresMs = expiresAt ? new Date(expiresAt).getTime() : NaN;
  const isExpired =
    Number.isFinite(expiresMs) && now >= expiresMs;

  const trimmedTrackingLink = trackingLink.trim();
  const trackingWaUrl = trimmedTrackingLink
    ? buildTrackingWaUrl(customerPhone, customerName, trimmedTrackingLink)
    : '';

  return (
    <div
      data-testid="rapido-panel"
      className="w-full rounded-xl border border-order-rapido-border bg-order-rapido-bg p-3.5 space-y-3"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] font-semibold text-order-rapido-text flex items-center gap-1.5">
          <Bike size={13} className="shrink-0" />
          Rapido Drop Page
        </p>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Rapido panel"
          className="text-order-rapido-text/70 hover:text-order-rapido-text"
        >
          <X size={14} />
        </button>
      </div>

      {!eligible ? (
        <p className="text-xs font-medium text-order-rapido-text" data-testid="rapido-ineligible-reason">
          Drop link is only available for preparing or ready orders with no rider assigned.
        </p>
      ) : status === 'loading' ? (
        <p role="status" className="text-xs font-medium text-order-rapido-text">
          Generating drop page QR...
        </p>
      ) : status === 'error' ? (
        <div className="space-y-2" data-testid="rapido-mint-error">
          <p className="text-xs font-semibold text-order-danger-text">
            {mintError || 'Could not create the Rapido drop link.'}
          </p>
          <button
            type="button"
            onClick={() => setMintTick((n) => n + 1)}
            className="px-3 py-1.5 rounded-lg border border-order-rapido-border bg-white text-order-rapido-text text-xs font-semibold"
          >
            Retry
          </button>
        </div>
      ) : isExpired ? (
        <div className="space-y-2" data-testid="rapido-qr-expired">
          <p className="text-xs font-semibold text-order-rapido-text">
            This drop link has expired.
          </p>
          <button
            type="button"
            onClick={() => setMintTick((n) => n + 1)}
            className="px-3 py-1.5 rounded-lg border border-order-rapido-border bg-white text-order-rapido-text text-xs font-semibold"
          >
            New QR
          </button>
        </div>
      ) : (
        <div className="flex flex-col sm:flex-row items-start gap-3">
          {qrDataUrl && (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={qrDataUrl}
              alt="Rapido Drop Page QR"
              data-testid="rapido-drop-qr"
              className="h-36 w-36 rounded-xl border border-order-rapido-border bg-white p-1 shrink-0"
            />
          )}
          <div className="space-y-2 min-w-0">
            {dropUrl && (
              <a
                href={dropUrl}
                target="_blank"
                rel="noopener noreferrer"
                data-testid="rapido-get-address"
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 bg-order-cta hover:bg-order-cta-hover text-white rounded-xl text-[10px] font-semibold uppercase tracking-wide transition-colors"
              >
                <Bike size={12} />
                Get Address
              </a>
            )}
            <p className="text-[10px] text-order-muted">
              Scan the QR on your phone to copy the drop details, or open the link on this device.
            </p>
          </div>
        </div>
      )}

      {/* Tracking link section */}
      {!showTracking ? (
        <button
          type="button"
          onClick={() => setShowTracking(true)}
          className="w-full text-[10px] font-semibold text-orange-700 underline underline-offset-2 text-left"
        >
          + Paste Rapido tracking link to send customer
        </button>
      ) : (
        <div className="space-y-2">
          <div className="flex gap-2 items-center">
            <input
              type="url"
              placeholder="Paste Rapido tracking link..."
              value={trackingLink}
              onChange={(e) => setTrackingLink(e.target.value)}
              className="flex-1 px-3 py-2 text-[10px] rounded-xl border border-orange-200 bg-white focus:outline-none focus:border-orange-400 font-bold"
            />
            <button
              type="button"
              onClick={() => {
                setShowTracking(false);
                setTrackingLink('');
              }}
              className="text-orange-400 hover:text-orange-600"
              aria-label="Close tracking input"
            >
              <X size={14} />
            </button>
          </div>
          {trimmedTrackingLink && (
            <a
              href={trackingWaUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="w-full flex items-center justify-center gap-1.5 px-3 py-2.5 bg-green-500 hover:bg-green-600 text-white rounded-xl text-[10px] font-semibold uppercase tracking-wide transition-colors"
            >
              <Send size={12} />
              Send Tracking to Customer
            </a>
          )}
        </div>
      )}
    </div>
  );
}

export default function RapidoDispatch({
  orderId,
  customerName,
  customerPhone,
  orderStatus,
  riderId,
  isRapidoBooked,
  updating,
  onBookRapido,
  onUnbookRapido,
}: RapidoDispatchProps) {
  const [panelOpen, setPanelOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState<'book' | 'unbook' | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);

  const eligible =
    (orderStatus === 'preparing' || orderStatus === 'ready') && !riderId;
  const busy = updating || actionBusy !== null;

  const handleBook = async () => {
    if (!onBookRapido || busy) return;
    setActionBusy('book');
    setControlError(null);
    try {
      const res = await onBookRapido(orderId);
      if (!res.success) {
        setControlError(res.error || 'Failed to book Rapido');
        return;
      }
      setPanelOpen(true);
    } catch {
      setControlError('Failed to book Rapido');
    } finally {
      setActionBusy(null);
    }
  };

  const handleUnbook = async () => {
    if (!onUnbookRapido || busy) return;
    setActionBusy('unbook');
    setControlError(null);
    try {
      const res = await onUnbookRapido(orderId);
      if (!res.success) {
        setControlError(res.error || 'Failed to unbook Rapido');
      }
    } catch {
      setControlError('Failed to unbook Rapido');
    } finally {
      setActionBusy(null);
    }
  };

  const controls = eligible ? (
    isRapidoBooked ? (
      <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-xl border border-order-rapido-border bg-order-rapido-bg">
        <button
          type="button"
          onClick={() => setPanelOpen((prev) => !prev)}
          aria-expanded={panelOpen}
          className="inline-flex items-center gap-1 text-[11px] font-semibold text-order-rapido-text"
        >
          <Bike size={12} className="shrink-0" />
          Booked for Rapido
        </button>
        {onUnbookRapido && (
          <button
            type="button"
            disabled={busy}
            onClick={handleUnbook}
            className="text-[11px] font-semibold text-order-rapido-text underline underline-offset-2 disabled:opacity-50"
          >
            Unbook
          </button>
        )}
      </div>
    ) : (
      <button
        type="button"
        disabled={busy || !onBookRapido}
        onClick={handleBook}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-order-rapido-border bg-order-rapido-bg hover:brightness-95 text-order-rapido-text text-xs font-semibold transition-colors disabled:opacity-50"
      >
        <Bike size={13} className="shrink-0" />
        Book Rapido
      </button>
    )
  ) : (
    <div className="flex flex-wrap items-center gap-2">
      {isRapidoBooked && orderStatus !== 'out_for_delivery' && (
        <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-xl border border-order-rapido-border bg-order-rapido-bg">
          <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-order-rapido-text">
            <Bike size={12} className="shrink-0" />
            Booked for Rapido
          </span>
          {onUnbookRapido && (
            <button
              type="button"
              disabled={busy}
              onClick={handleUnbook}
              className="text-[11px] font-semibold text-order-rapido-text underline underline-offset-2 disabled:opacity-50"
            >
              Unbook
            </button>
          )}
        </div>
      )}
      <button
        type="button"
        onClick={() => setPanelOpen((prev) => !prev)}
        aria-expanded={panelOpen}
        aria-label="Open Rapido panel"
        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl border border-order-rapido-border bg-order-rapido-bg hover:brightness-95 text-order-rapido-text text-xs font-semibold transition-colors"
      >
        <Bike size={13} className="shrink-0" />
        Rapido
      </button>
    </div>
  );

  return (
    <div
      className={`space-y-2 min-w-0 ${eligible ? 'w-full' : ''}`}
      data-testid={eligible ? 'rapido-control' : 'rapido-tools'}
    >
      <div className="flex flex-wrap items-center gap-2">
        {controls}
      </div>

      {controlError && (
        <p role="alert" data-testid="rapido-control-error" className="text-[11px] font-semibold text-order-danger-text">
          {controlError}
        </p>
      )}

      {panelOpen && (
        <RapidoPanel
          orderId={orderId}
          eligible={eligible}
          customerName={customerName}
          customerPhone={customerPhone}
          onClose={() => setPanelOpen(false)}
        />
      )}
    </div>
  );
}

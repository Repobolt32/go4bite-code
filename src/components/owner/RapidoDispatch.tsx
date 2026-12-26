'use client';

import { useEffect, useState } from 'react';
import QRCode from 'qrcode';
import { Bike, Check, Truck, X } from 'lucide-react';
import { createRapidoDropUrl } from '@/app/actions/rapidoDropActions';

export interface RapidoDispatchProps {
  orderId: string;
  friendlyId?: string | null;
  customerName?: string;
  customerPhone?: string;
  orderStatus: string;
  riderId: string | null;
  isRapidoBooked: boolean;
  updating: boolean;
  onBookRapido?: (orderId: string) => Promise<{ success: boolean; error?: string }>;
  onUnbookRapido?: (orderId: string) => Promise<{ success: boolean; error?: string }>;
  onDispatch?: (orderId: string) => Promise<void> | void;
  layout?: 'inline' | 'grid';
}

function RapidoPanel({
  orderId,
  eligible,
  orderStatus,
  isRapidoBooked,
  busy,
  actionError,
  onBook,
  onUnbook,
  onDispatch,
  canBook,
  canUnbook,
  canDispatchHandler,
  onClose,
}: {
  orderId: string;
  eligible: boolean;
  orderStatus: string;
  isRapidoBooked: boolean;
  busy: boolean;
  actionError: string | null;
  onBook: () => void;
  onUnbook: () => void;
  onDispatch: () => void;
  canBook: boolean;
  canUnbook: boolean;
  canDispatchHandler: boolean;
  onClose: () => void;
}) {
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [mintError, setMintError] = useState<string | null>(null);
  const [mintTick, setMintTick] = useState(0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!eligible) return;
    let active = true;
    setStatus('loading');
    setMintError(null);
    setQrDataUrl(null);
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
  const isExpired = Number.isFinite(expiresMs) && now >= expiresMs;
  const isReady = orderStatus === 'ready';
  const showUnbook = isRapidoBooked && orderStatus !== 'out_for_delivery' && canUnbook;

  return (
    <div
      data-testid="rapido-panel"
      className="w-full rounded-xl border border-order-panel-border bg-white p-3.5 space-y-3 text-order-detail"
    >
      <div className="flex items-center justify-between gap-2">
        <p className="text-[11px] font-semibold text-order-detail flex items-center gap-1.5">
          <Bike size={13} className="shrink-0" />
          Rapido Drop Page
        </p>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close Rapido panel"
          className="text-slate-500 hover:text-slate-900"
        >
          <X size={14} />
        </button>
      </div>

      {!eligible ? (
        <p className="text-xs font-medium text-slate-600" data-testid="rapido-ineligible-reason">
          Drop link is only available for preparing or ready orders with no rider assigned.
        </p>
      ) : status === 'loading' ? (
        <p role="status" className="text-xs font-medium text-slate-600">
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
            className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-order-detail hover:bg-slate-50 text-xs font-semibold"
          >
            Retry
          </button>
        </div>
      ) : isExpired ? (
        <div className="space-y-2" data-testid="rapido-qr-expired">
          <p className="text-xs font-semibold text-order-detail">
            This drop link has expired.
          </p>
          <button
            type="button"
            onClick={() => setMintTick((n) => n + 1)}
            className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-order-detail hover:bg-slate-50 text-xs font-semibold"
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
              className="h-36 w-36 rounded-xl border border-slate-200 bg-white p-1 shrink-0"
            />
          )}
          <div className="flex-1 space-y-2.5 min-w-0">
            {!isRapidoBooked ? (
              <>
                <button
                  type="button"
                  disabled={busy || !canBook}
                  onClick={onBook}
                  className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-4 rounded-lg border border-black/20 bg-order-rapido-yellow hover:bg-order-rapido-yellow-hover text-black text-xs font-bold shadow-sm transition-colors disabled:opacity-50"
                >
                  Booked
                </button>
                <p className="text-[11px] leading-relaxed text-slate-600">
                  Scan QR on phone to copy drop details, book in Rapido, then tap Booked.
                </p>
              </>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    data-testid="rapido-booked-badge"
                    className="inline-flex items-center gap-1 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-800"
                  >
                    <Check size={13} className="shrink-0" aria-hidden="true" />
                    Booked
                  </span>
                </div>
                <div className="space-y-1">
                  <button
                    type="button"
                    disabled={busy || !isReady || !canDispatchHandler}
                    onClick={onDispatch}
                    className="inline-flex items-center justify-center gap-1.5 min-h-[40px] px-4 rounded-lg bg-order-band-assigned hover:bg-emerald-700 text-white text-xs font-bold shadow-sm transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    <Truck size={13} className="shrink-0" />
                    Dispatched
                  </button>
                  {!isReady && (
                    <p className="text-[11px] font-medium text-slate-500">
                      Mark Food Is Ready first
                    </p>
                  )}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {actionError && (
        <p
          role="alert"
          data-testid="rapido-control-error"
          className="text-[11px] font-semibold text-order-danger-text"
        >
          {actionError}
        </p>
      )}

      {showUnbook && (
        <div className="flex justify-end pt-1 border-t border-slate-100">
          <button
            type="button"
            disabled={busy}
            onClick={onUnbook}
            className="text-[11px] font-semibold text-slate-600 hover:text-slate-900 underline underline-offset-2 disabled:opacity-50"
          >
            Unbook
          </button>
        </div>
      )}
    </div>
  );
}

export default function RapidoDispatch({
  orderId,
  orderStatus,
  riderId,
  isRapidoBooked,
  updating,
  onBookRapido,
  onUnbookRapido,
  onDispatch,
  layout = 'inline',
}: RapidoDispatchProps) {
  const [panelOpen, setPanelOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState<'book' | 'unbook' | 'dispatch' | null>(null);
  const [controlError, setControlError] = useState<string | null>(null);

  const isGrid = layout === 'grid';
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
        return;
      }
      setPanelOpen(false);
    } catch {
      setControlError('Failed to unbook Rapido');
    } finally {
      setActionBusy(null);
    }
  };

  const handleDispatch = async () => {
    if (!onDispatch || busy || orderStatus !== 'ready') return;
    setActionBusy('dispatch');
    setControlError(null);
    try {
      await Promise.resolve(onDispatch(orderId));
    } catch {
      setControlError('Failed to dispatch order');
    } finally {
      setActionBusy(null);
    }
  };

  const togglePanel = () => {
    setControlError(null);
    setPanelOpen((prev) => !prev);
  };

  const controls = eligible ? (
    <button
      type="button"
      onClick={togglePanel}
      aria-expanded={panelOpen}
      className={`inline-flex items-center justify-center gap-1.5 rounded-lg border border-black/20 bg-order-rapido-yellow hover:bg-order-rapido-yellow-hover text-black font-bold shadow-sm transition-colors ${
        isGrid ? 'h-full min-h-[46px] w-full px-2 text-xs' : 'min-h-[44px] px-4 text-xs'
      }`}
    >
      <Bike size={14} className="shrink-0" />
      {isRapidoBooked ? 'Booked' : 'Rapido'}
    </button>
  ) : (
    <div className={`flex flex-wrap items-center gap-2 ${isGrid ? 'w-full h-full' : ''}`}>
      <button
        type="button"
        onClick={togglePanel}
        aria-expanded={panelOpen}
        aria-label="Open Rapido panel"
        className={`inline-flex items-center justify-center gap-1.5 px-4 rounded-lg border border-black/20 bg-order-rapido-yellow hover:bg-order-rapido-yellow-hover text-black text-xs font-bold transition-colors ${
          isGrid ? 'w-full h-full min-h-[46px]' : 'min-h-[44px]'
        }`}
      >
        <Bike size={14} className="shrink-0" />
        Rapido
      </button>
    </div>
  );

  const panelNode = panelOpen ? (
    <RapidoPanel
      orderId={orderId}
      eligible={eligible}
      orderStatus={orderStatus}
      isRapidoBooked={isRapidoBooked}
      busy={busy}
      actionError={controlError}
      onBook={() => void handleBook()}
      onUnbook={() => void handleUnbook()}
      onDispatch={() => void handleDispatch()}
      canBook={!!onBookRapido}
      canUnbook={!!onUnbookRapido}
      canDispatchHandler={!!onDispatch}
      onClose={() => setPanelOpen(false)}
    />
  ) : null;

  if (isGrid) {
    return (
      <>
        <div
          data-testid={eligible ? 'rapido-control' : 'rapido-tools'}
          className="min-w-0 flex flex-col justify-center gap-1"
        >
          {controls}
        </div>
        {panelNode && <div className="col-span-full">{panelNode}</div>}
      </>
    );
  }

  return (
    <div
      className="space-y-2 min-w-0 w-full"
      data-testid={eligible ? 'rapido-control' : 'rapido-tools'}
    >
      <div className="flex flex-wrap items-center justify-end gap-2">{controls}</div>
      {panelNode}
    </div>
  );
}

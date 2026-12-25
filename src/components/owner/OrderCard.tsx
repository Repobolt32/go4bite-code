'use client';

import { useState, useEffect, memo } from 'react';
import { motion } from 'framer-motion';
import {
  CheckCircle2,
  Truck,
  Printer,
  AlertTriangle,
  Bike,
  MapPin,
  Zap,
  User,
  ChevronDown,
  ExternalLink,
} from 'lucide-react';
import type { OrderRecord } from '@/types/orders';
import type { BatchRecommendationResult, LostBatchAlert } from '@/app/actions/ownerActions';
import PrepTimer from './PrepTimer';
import RiderPanel from './RiderPanel';
import { formatFriendlyId } from '@/lib/formatFriendlyId';
import RapidoDispatch from './RapidoDispatch';
import { CANCEL_FREE_WINDOW_SECONDS } from '@/lib/cancellation';
import { resolveReleaseAnchorMs } from '@/lib/releaseWindow';

type OwnerCancelResult = { success: boolean; error?: string };
type RapidoActionResult = { success: boolean; error?: string };

interface OrderCardProps {
  order: OrderRecord;
  updating: boolean;
  // Optional for cancelled-order Food Returns cards only — all other callers
  // (Kitchen/Dispatched/Pending Acceptance) must pass these lifecycle handlers.
  // Guards below make missing handlers a no-button rather than a silent no-op.
  onAccept?: (id: string) => void;
  onFoodReady?: (id: string) => void;
  onDispatch?: (id: string) => void;
  onMarkDelivered?: (orderId: string) => void;
  onConfirmDeliveryOverride?: (orderId: string) => void;
  onBookRapido?: (orderId: string) => Promise<RapidoActionResult>;
  onUnbookRapido?: (orderId: string) => Promise<RapidoActionResult>;
  onCancelOrder?: (orderId: string, reason: string) => Promise<OwnerCancelResult>;
  recommendation?: BatchRecommendationResult | null;
  anchorFriendlyId?: string;
  onCombine?: (orderAId: string, orderBId: string) => void;
  combinedRiderName?: string | null;
  mergeAlert?: LostBatchAlert | null;
  onMerge?: (orderAId: string, orderBId: string) => void;
  dispatchError?: string | null;
  onPrintBill?: (id: string) => void;
  onPrintKot?: (id: string) => void;
}

function getHeaderTheme(status: string | null | undefined, riderId: string | null | undefined) {
  const normalized = (status || 'confirmed').toLowerCase();
  if (normalized === 'out_for_delivery') {
    return {
      bandClass: 'bg-order-band-dispatched',
      pillClass: 'bg-order-pill-dispatched-bg text-order-pill-dispatched-text',
      pillText: 'OUT FOR DELIVERY',
    };
  }
  const baseLabel = normalized.replace(/_/g, ' ').toUpperCase();
  if (riderId && (normalized === 'preparing' || normalized === 'ready')) {
    return {
      bandClass: 'bg-order-band-assigned',
      pillClass: 'bg-order-pill-assigned-bg text-order-pill-assigned-text',
      pillText: `${baseLabel} · RIDER ASSIGNED`,
    };
  }
  return {
    bandClass: 'bg-order-band-unassigned',
    pillClass: 'bg-order-pill-unassigned-bg text-order-pill-unassigned-text',
    pillText: baseLabel,
  };
}

function getPaymentLabel(
  paymentMethod: string | null | undefined,
  paymentStatus: string | null | undefined,
): 'COD' | 'Paid' | 'Unpaid' {
  if (paymentMethod === 'cod') return 'COD';
  if (paymentStatus === 'paid') return 'Paid';
  return 'Unpaid';
}

function OFDElapsedTimer({
  startedAt,
  isRapido,
  overdueAfter = 60,
  remindPhone,
  orderId,
}: {
  startedAt: string | null;
  isRapido: boolean;
  overdueAfter?: number;
  remindPhone?: string | null;
  orderId?: string;
}) {
  const [elapsedMin, setElapsedMin] = useState(0);

  useEffect(() => {
    if (!startedAt) return;
    const update = () => {
      const started = new Date(startedAt).getTime();
      if (Number.isFinite(started)) {
        setElapsedMin(Math.floor((Date.now() - started) / 60000));
      }
    };
    update();
    const interval = setInterval(update, 30000);
    return () => clearInterval(interval);
  }, [startedAt]);

  const isOverdue = elapsedMin >= overdueAfter;

  return (
    <div
      className={`p-3 rounded-xl border ${
        isOverdue ? 'border-red-200 bg-red-50' : 'border-order-rapido-border bg-order-rapido-bg'
      }`}
    >
      <p
        className={`text-[11px] font-semibold flex items-center justify-between gap-2 ${
          isOverdue ? 'text-red-700' : 'text-order-rapido-text'
        }`}
      >
        <span>{isRapido ? '🛵 Out with Rapido' : '📦 Out (manual dispatch)'}</span>
        <span>
          {elapsedMin}m elapsed {isOverdue && `⚠️ Overdue (>${overdueAfter}m)`}
        </span>
      </p>
      {isOverdue && remindPhone && (
        <a
          href={`https://wa.me/91${remindPhone}?text=${encodeURIComponent(
            `Reminder: order ${orderId} has been out for delivery ${elapsedMin} min. Please update the status.`,
          )}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-block mt-1 text-[11px] font-semibold text-red-700 underline"
        >
          Remind rider
        </a>
      )}
    </div>
  );
}

function OrderCardInner({
  order,
  updating,
  onAccept,
  onFoodReady,
  onDispatch,
  onMarkDelivered,
  onConfirmDeliveryOverride,
  onBookRapido,
  onUnbookRapido,
  onCancelOrder,
  recommendation,
  anchorFriendlyId,
  onCombine,
  combinedRiderName,
  mergeAlert,
  onMerge,
  dispatchError,
  onPrintBill,
  onPrintKot,
}: OrderCardProps) {
  const [recDismissed, setRecDismissed] = useState(false);
  const [mergeDismissed, setMergeDismissed] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [cancelOpen, setCancelOpen] = useState(false);
  const [cancelReason, setCancelReason] = useState('');
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState(false);

  const isBatchedTrip = !!order.batch_id;
  const isRapidoBooked = !!order.rapido_booked_at;
  const headerTheme = getHeaderTheme(order.order_status, order.rider_id);
  const paymentLabel = getPaymentLabel(order.payment_method, order.payment_status);

  useEffect(() => {
    if (order.order_status !== 'confirmed') return;
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, [order.order_status]);

  const releaseAnchorMs = resolveReleaseAnchorMs({
    payment_method: order.payment_method,
    paid_at: order.paid_at,
    created_at: order.created_at,
  });
  const confirmedReleased =
    releaseAnchorMs !== null &&
    now - releaseAnchorMs >= CANCEL_FREE_WINDOW_SECONDS * 1000;
  const statusAllowsCancel =
    (order.order_status === 'confirmed' && confirmedReleased) ||
    order.order_status === 'preparing' ||
    order.order_status === 'ready';
  const canCancel = !!onCancelOrder && statusAllowsCancel && !order.delivered_at;

  const showRecommend =
    order.order_status === 'ready' &&
    !order.rider_id &&
    !order.batch_id &&
    recommendation &&
    onCombine &&
    !recDismissed;
  const showCombined =
    order.order_status === 'ready' &&
    order.batch_id &&
    order.rider_id;
  const showMerge =
    mergeAlert &&
    onMerge &&
    !mergeDismissed &&
    !order.batch_id;

  const hasFooterActions =
    (order.order_status === 'confirmed' && !!onAccept) ||
    (order.order_status === 'preparing' && !!onFoodReady) ||
    (order.order_status === 'ready' && !!onDispatch) ||
    order.order_status === 'out_for_delivery' ||
    canCancel;

  const submitCancel = async () => {
    if (!onCancelOrder || cancelling) return;
    const trimmed = cancelReason.trim();
    if (trimmed.length < 3) {
      setCancelError('Give a short reason (at least 3 characters).');
      return;
    }
    setCancelling(true);
    setCancelError(null);
    try {
      const res = await onCancelOrder(order.id, trimmed);
      if (res && !res.success) {
        setCancelError(res.error || 'Could not cancel this order.');
      }
    } catch {
      setCancelError('Could not cancel this order.');
    } finally {
      setCancelling(false);
    }
  };

  const mapsUrl =
    order.lat != null && order.lng != null
      ? `https://maps.google.com/?q=${order.lat},${order.lng}`
      : null;

  return (
    <motion.div
      layout="position"
      initial={{ opacity: 0, x: -20 }}
      animate={{ opacity: 1, x: 0 }}
      exit={{ opacity: 0, scale: 0.95 }}
      className={`glass-card overflow-hidden rounded-2xl border border-[#E5E7EB] bg-order-surface flex flex-col min-w-0 ${
        updating ? 'opacity-70 pointer-events-none' : ''
      }`}
    >
      {/* Solid coloured header band */}
      <div
        data-testid="order-card-header"
        className={`${headerTheme.bandClass} px-4 py-3.5 text-white space-y-2`}
      >
        <div className="flex items-start justify-between gap-2">
          <span className="font-mono font-extrabold text-base tracking-tight text-white">
            {formatFriendlyId(order.friendly_id, order.id)}
          </span>
          <span
            data-testid="order-status-pill"
            className={`px-2.5 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide shrink-0 ${headerTheme.pillClass}`}
          >
            {headerTheme.pillText}
          </span>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-white/95">
          <span className="font-semibold tabular-nums">
            BILL: <span>₹{order.total_amount ?? 0}</span> (<span>{paymentLabel}</span>)
          </span>
          {order.prep_deadline && order.order_status === 'preparing' && (
            <PrepTimer prepDeadline={order.prep_deadline} />
          )}
        </div>

        {(order.order_status === 'out_for_delivery' && order.pickup_otp_verified_at) ||
        order.delivery_override_reason ||
        isRapidoBooked ? (
          <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
            {order.order_status === 'out_for_delivery' && order.pickup_otp_verified_at && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide bg-white/20 text-white">
                {order.manual_dispatch === false ? 'Rider verified' : 'Manual dispatch'}
              </span>
            )}
            {order.delivery_override_reason ? (
              <span
                title={order.delivery_override_reason}
                className="px-2.5 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide bg-white/20 text-white"
              >
                Owner override ·{' '}
                {order.delivery_override_reason.length > 60
                  ? order.delivery_override_reason.slice(0, 57) + '…'
                  : order.delivery_override_reason}
              </span>
            ) : null}
            {isRapidoBooked && (
              <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide bg-white/20 text-white inline-flex items-center gap-1">
                <Bike size={11} className="shrink-0" /> Rapido
              </span>
            )}
          </div>
        ) : null}
      </div>

      {/* White card body */}
      <div className="p-4 flex flex-col gap-3 flex-1 min-w-0">
        {/* Expandable Customer & Items panel (collapsed by default) */}
        <details className="group rounded-xl border border-slate-200/80 bg-slate-100 text-order-ink">
          <summary className="flex cursor-pointer items-center justify-between gap-2 px-3.5 py-2.5 text-xs font-semibold text-order-ink select-none list-none">
            <span className="flex items-center gap-2 min-w-0">
              <User size={15} className="shrink-0 text-order-muted" />
              <span className="truncate">Customer &amp; Items (Click to View)</span>
            </span>
            <ChevronDown
              size={15}
              className="shrink-0 text-order-muted transition-transform group-open:rotate-180"
            />
          </summary>

          <div
            data-testid="customer-details-panel"
            className="px-3.5 pb-3 pt-2.5 border-t border-slate-200/70 space-y-2.5 text-xs max-h-48 overflow-y-auto bg-slate-100"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-order-ink">{order.customer_name}</span>
              {order.customer_phone && (
                <a
                  href={`tel:${order.customer_phone}`}
                  className="font-semibold text-order-cta hover:underline tabular-nums"
                >
                  {order.customer_phone}
                </a>
              )}
            </div>

            <div className="flex items-start gap-1.5 text-[11px] text-order-muted">
              <MapPin size={13} className="shrink-0 mt-0.5" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="break-words">{order.delivery_address}</p>
                {mapsUrl && (
                  <a
                    href={mapsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 font-semibold text-order-cta hover:underline"
                  >
                    Open in Maps <ExternalLink size={11} />
                  </a>
                )}
              </div>
            </div>

            {order.items.length > 0 && (
              <div className="rounded-lg border border-slate-200/70 bg-order-panel-bg p-2.5 space-y-1.5">
                {order.items.map((item) => {
                  const unitPrice = item.price ?? item.price_at_order;
                  const linePrice =
                    typeof unitPrice === 'number' && Number.isFinite(unitPrice)
                      ? unitPrice * item.quantity
                      : null;
                  return (
                    <div
                      key={item.id ?? `${item.name}-${item.quantity}`}
                      className="flex items-center justify-between gap-2 text-xs text-order-ink"
                    >
                      <span className="font-medium min-w-0 break-words">
                        {item.quantity}x {item.name}
                      </span>
                      {linePrice !== null && (
                        <span className="font-semibold tabular-nums shrink-0">
                          ₹{linePrice}
                        </span>
                      )}
                    </div>
                  );
                })}
              </div>
            )}

            {order.customer_help_message && (
              <div className="rounded-lg border border-order-danger-border bg-order-pill-unassigned-bg/60 px-2.5 py-1.5 text-[11px] font-medium text-order-pill-unassigned-text">
                {order.customer_help_message}
              </div>
            )}

            <div className="flex items-center justify-between gap-2 border-t border-slate-200 pt-2 font-semibold text-order-ink">
              <span>Order total</span>
              <span className="font-mono tabular-nums">₹{Number(order.total_amount ?? 0)}</span>
            </div>
          </div>
        </details>

        {/* Pickup code lives inside the rider strip for preparing/ready */}
        <RiderPanel
          variant="strip"
          orderId={order.id}
          orderStatus={order.order_status || 'confirmed'}
          riderId={order.rider_id}
          riderPhone={order.rider_phone}
          isBatchedTrip={isBatchedTrip}
        />

        {order.rider_earning != null && order.rider_earning > 0 && (
          <div className="flex items-center">
            <span className="px-2.5 py-1 rounded-full bg-order-pill-assigned-bg/60 border border-order-pill-assigned-bg text-order-pill-assigned-text text-[11px] font-semibold tabular-nums">
              Rider earns ₹{order.rider_earning}
            </span>
          </div>
        )}

        {/* Single Rapido control region (books/unbooks + opens the Drop Page panel) */}
        <div className="flex flex-wrap items-start justify-between gap-2 min-w-0">
          <div className="flex flex-wrap items-center gap-2 ml-auto min-w-0">
            <RapidoDispatch
              orderId={order.id}
              friendlyId={order.friendly_id}
              customerName={order.customer_name}
              customerPhone={order.customer_phone}
              orderStatus={order.order_status || 'confirmed'}
              riderId={order.rider_id}
              isRapidoBooked={isRapidoBooked}
              updating={updating}
              onBookRapido={onBookRapido}
              onUnbookRapido={onUnbookRapido}
            />
          </div>
        </div>

        {order.order_status === 'out_for_delivery' && (
          <OFDElapsedTimer
            startedAt={order.rider_started_at ?? order.updated_at}
            isRapido={isRapidoBooked}
            overdueAfter={order.rider_id ? 90 : 60}
            remindPhone={order.rider_id ? order.rider_phone : null}
            orderId={order.id}
          />
        )}

        {/* Inline dispatch failure (replaces alert() — visible on a busy screen) */}
        {dispatchError && (
          <div className="rounded-xl border border-order-danger-border bg-order-pill-unassigned-bg/50 p-3">
            <p className="text-xs font-semibold text-order-danger-text">{dispatchError}</p>
          </div>
        )}

        {/* Batch recommend block */}
        {showRecommend && recommendation && onCombine && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 space-y-2">
            <p className="text-xs font-semibold text-amber-800 flex items-center gap-1.5">
              <Zap size={13} className="shrink-0" />
              <span>
                RECOMMEND: Batch onto {recommendation.riderName || 'Rider'}&apos;s trip (Order A{' '}
                {anchorFriendlyId
                  ? formatFriendlyId(anchorFriendlyId, recommendation.orderAId)
                  : formatFriendlyId(null, recommendation.orderAId)}
                )
              </span>
            </p>
            <p className="text-[11px] font-bold text-amber-700">1 rider · 1 trip · 2 stops</p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onCombine(recommendation.orderAId, recommendation.orderBId)}
                className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 bg-amber-500 hover:bg-amber-600 text-white rounded-xl text-xs font-semibold transition-colors"
              >
                <CheckCircle2 size={14} /> Combine with {recommendation.riderName || 'Rider'}
              </button>
              <button
                type="button"
                onClick={() => setRecDismissed(true)}
                className="px-3 py-2 bg-order-surface text-amber-700 rounded-xl border border-amber-200 hover:bg-amber-100 text-xs font-semibold transition-colors"
              >
                Assign solo
              </button>
            </div>
          </div>
        )}

        {/* Post-hoc merge banner */}
        {showMerge && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 space-y-2">
            <p className="text-xs font-bold text-emerald-700">
              {`Solo ₹${mergeAlert.soloA}+₹${mergeAlert.soloB} → Trip ₹${mergeAlert.tripEarning}`}
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => onMerge(mergeAlert.orderAId, mergeAlert.orderBId)}
                className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 bg-emerald-500 hover:bg-emerald-600 text-white rounded-xl text-xs font-semibold transition-colors"
              >
                <CheckCircle2 size={14} /> Merge into 1 trip
              </button>
              <button
                type="button"
                onClick={() => setMergeDismissed(true)}
                className="px-3 py-2 bg-order-surface text-emerald-700 rounded-xl border border-emerald-200 hover:bg-emerald-100 text-xs font-semibold transition-colors"
              >
                Not now
              </button>
            </div>
          </div>
        )}

        {/* Just-combined banner */}
        {showCombined && (
          <div className="rounded-xl border border-blue-200 bg-blue-50 p-3">
            <p className="text-xs font-semibold text-blue-800">
              Combined{combinedRiderName ? ` with ${combinedRiderName}` : ''} · Stop 2 of 2 — tap
              Dispatch
            </p>
          </div>
        )}
      </div>

      {/* White footer action bar */}
      {hasFooterActions && (
        <div className="px-4 py-3 bg-order-surface border-t border-slate-100 flex flex-wrap items-center gap-2 mt-auto">
          {order.order_status === 'confirmed' && onAccept && (
            <>
              {onPrintKot && (
                <button
                  type="button"
                  onClick={() => onPrintKot(order.id)}
                  disabled={updating}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-order-surface text-order-ink rounded-xl border border-order-outline-border hover:bg-order-panel-bg text-xs font-semibold btn-press disabled:opacity-50"
                >
                  <Printer size={14} /> KOT
                </button>
              )}
              <button
                type="button"
                onClick={() => onAccept(order.id)}
                disabled={updating}
                className="flex-1 inline-flex items-center justify-center gap-1.5 px-5 py-2.5 bg-order-cta hover:bg-order-cta-hover text-white rounded-xl text-xs font-semibold btn-press disabled:opacity-50"
              >
                <CheckCircle2 size={14} /> Accept Order
              </button>
            </>
          )}

          {order.order_status === 'preparing' && onFoodReady && (
            <>
              {onPrintKot && (
                <button
                  type="button"
                  onClick={() => onPrintKot(order.id)}
                  disabled={updating}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-order-surface text-order-ink rounded-xl border border-order-outline-border hover:bg-order-panel-bg text-xs font-semibold btn-press disabled:opacity-50"
                >
                  <Printer size={14} /> KOT
                </button>
              )}
              <button
                type="button"
                onClick={() => onFoodReady(order.id)}
                disabled={updating}
                className="flex-1 inline-flex items-center justify-center gap-1.5 px-5 py-2.5 bg-order-cta hover:bg-order-cta-hover text-white rounded-xl text-xs font-semibold btn-press disabled:opacity-50"
              >
                <CheckCircle2 size={14} /> Food Ready
              </button>
            </>
          )}

          {order.order_status === 'ready' && onDispatch && (
            <>
              {onPrintBill && (
                <button
                  type="button"
                  onClick={() => onPrintBill(order.id)}
                  disabled={updating}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-order-surface text-order-ink rounded-xl border border-order-outline-border hover:bg-order-panel-bg text-xs font-semibold btn-press disabled:opacity-50"
                >
                  <Printer size={14} /> Bill
                </button>
              )}
              <button
                type="button"
                onClick={() => onDispatch(order.id)}
                disabled={updating}
                title={
                  order.rider_id
                    ? 'Manual dispatch - use only if the rider cannot enter the code'
                    : 'No rider assigned — records a manual dispatch without a rider'
                }
                className="flex-1 inline-flex items-center justify-center gap-1.5 px-5 py-2.5 bg-order-cta hover:bg-order-cta-hover text-white rounded-xl text-xs font-semibold btn-press disabled:opacity-50"
              >
                <Truck size={14} /> Manual dispatch
              </button>
            </>
          )}

          {order.order_status === 'out_for_delivery' && (
            <>
              {onPrintBill && (
                <button
                  type="button"
                  onClick={() => onPrintBill(order.id)}
                  disabled={updating}
                  className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 bg-order-surface text-order-ink rounded-xl border border-order-outline-border hover:bg-order-panel-bg text-xs font-semibold btn-press disabled:opacity-50"
                >
                  <Printer size={14} /> Bill
                </button>
              )}
              {onConfirmDeliveryOverride && !!order.rider_id && (
                <button
                  type="button"
                  onClick={() => onConfirmDeliveryOverride(order.id)}
                  disabled={updating}
                  title="Rider at door but proof/GPS failed — credit the rider and record delivery"
                  className="flex-1 inline-flex items-center justify-center gap-1.5 px-5 py-2.5 bg-order-cta hover:bg-order-cta-hover text-white rounded-xl text-xs font-semibold btn-press disabled:opacity-40"
                >
                  <AlertTriangle size={14} /> Override
                </button>
              )}
              <button
                type="button"
                onClick={() => onMarkDelivered?.(order.id)}
                disabled={!!order.rider_id || updating}
                title={order.rider_id ? 'Rider completes delivery' : undefined}
                className={`inline-flex items-center justify-center gap-1.5 rounded-xl text-xs font-semibold btn-press ${
                  order.rider_id
                    ? 'px-4 py-2.5 bg-order-surface text-slate-400 border border-order-outline-border cursor-not-allowed'
                    : 'flex-1 px-5 py-2.5 bg-order-cta hover:bg-order-cta-hover text-white disabled:opacity-40 disabled:cursor-not-allowed'
                }`}
              >
                <CheckCircle2 size={14} /> Delivered
              </button>
            </>
          )}

          {canCancel && (
            <button
              type="button"
              data-testid="owner-cancel-button"
              onClick={() => {
                setCancelOpen((prev) => !prev);
                setCancelError(null);
              }}
              disabled={updating || cancelling}
              aria-expanded={cancelOpen}
              className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl border border-red-200 bg-red-50 text-red-700 hover:bg-red-100 text-xs font-semibold btn-press disabled:opacity-50"
            >
              Cancel
            </button>
          )}
        </div>
      )}

      {canCancel && cancelOpen && (
        <div
          data-testid="owner-cancel-form"
          className="px-4 pb-4 bg-order-surface border-t border-slate-100 pt-3 space-y-2"
        >
          <label
            htmlFor={`cancel-reason-${order.id}`}
            className="block text-xs font-semibold text-order-ink"
          >
            Reason for cancelling
          </label>
          <textarea
            id={`cancel-reason-${order.id}`}
            data-testid="owner-cancel-reason"
            value={cancelReason}
            onChange={(e) => {
              setCancelReason(e.target.value);
              if (cancelError) setCancelError(null);
            }}
            placeholder="Why is this order being cancelled? (at least 3 characters)"
            rows={2}
            disabled={cancelling}
            className="w-full rounded-xl border border-slate-200 bg-white p-2.5 text-xs text-order-ink focus:outline-none focus:border-order-cta"
          />
          {cancelError && (
            <p role="alert" data-testid="owner-cancel-error" className="text-xs font-semibold text-red-700">
              {cancelError}
            </p>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="owner-cancel-confirm"
              onClick={() => void submitCancel()}
              disabled={cancelling || updating}
              className="flex-1 inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold btn-press disabled:opacity-50"
            >
              {cancelling ? 'Cancelling...' : 'Confirm cancel'}
            </button>
            <button
              type="button"
              data-testid="owner-cancel-dismiss"
              onClick={() => {
                setCancelOpen(false);
                setCancelError(null);
              }}
              disabled={cancelling}
              className="px-4 py-2.5 rounded-xl border border-slate-200 bg-order-surface text-order-ink text-xs font-semibold hover:bg-order-panel-bg disabled:opacity-50"
            >
              Keep order
            </button>
          </div>
        </div>
      )}
    </motion.div>
  );
}

export default memo(OrderCardInner);

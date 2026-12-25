'use client';

import { useEffect, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, Bike, Eye } from 'lucide-react';
import PickupCodePanel from './PickupCodePanel';

const RIDER_FETCH_TIMEOUT_MS = 10_000;

interface RiderPanelProps {
  orderId: string;
  orderStatus: string;
  riderId: string | null;
  riderPhone: string | null;
  onPresence?: (isOnline: boolean | null) => void;
  variant?: 'default' | 'strip';
  isBatchedTrip?: boolean;
  isRapidoBooked?: boolean;
  riderEarning?: number | null;
  rapidoSlot?: ReactNode;
}

export default function RiderPanel({
  orderId,
  orderStatus,
  riderId: initialRiderId,
  riderPhone: initialRiderPhone,
  onPresence,
  isBatchedTrip = false,
  isRapidoBooked = false,
  riderEarning,
  rapidoSlot,
}: RiderPanelProps) {
  const [riderId, setRiderId] = useState<string | null>(initialRiderId);
  const [riderPhone, setRiderPhone] = useState<string | null>(initialRiderPhone);
  const [riderName, setRiderName] = useState<string | null>(null);
  // null = unknown (fail open: no offline warning, actions enabled)
  const [riderOnline, setRiderOnline] = useState<boolean | null>(null);
  const [expanded, setExpanded] = useState(false);

  // Ref so the fetch callback never re-subscribes on parent re-renders.
  const presenceRef = useRef(onPresence);
  useEffect(() => {
    presenceRef.current = onPresence;
  });

  useEffect(() => {
    if (!riderId) return;
    let active = true;
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), RIDER_FETCH_TIMEOUT_MS);

    // Fail open: presence stays null (no offline warning, actions enabled) when
    // the lookup fails, returns 404/null, or aborts on timeout.
    fetch(`/api/admin/riders/${encodeURIComponent(riderId)}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return null;
        const body = (await res.json()) as {
          success?: boolean;
          data?: { name: string; phone: string; is_online: boolean | null } | null;
        };
        if (!body?.success || !body.data) return null;
        return body.data;
      })
      .then((data) => {
        if (!active || controller.signal.aborted || !data) return;
        setRiderName(data.name);
        if (data.phone) setRiderPhone(data.phone);
        const online = data.is_online ?? null;
        setRiderOnline(online);
        presenceRef.current?.(online);
      })
      .catch(() => {})
      .finally(() => {
        clearTimeout(timeoutId);
      });

    return () => {
      active = false;
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [riderId]);

  // Rider assignment is refreshed via parent polling (OwnerDashboardClient 15s poll); no realtime (view never emits).
  useEffect(() => {
    if (initialRiderId !== riderId) {
      setRiderId(initialRiderId);
      setRiderPhone(initialRiderPhone);
      setRiderName(null);
      setRiderOnline(null);
      presenceRef.current?.(null);
    } else if (initialRiderPhone !== riderPhone && initialRiderPhone) {
      setRiderPhone(initialRiderPhone);
    }
  }, [initialRiderId, initialRiderPhone, riderId, riderPhone]);

  const isOutForDelivery = orderStatus === 'out_for_delivery';
  const isStaged = orderStatus === 'preparing' || orderStatus === 'ready';
  const isConfirmed = orderStatus === 'confirmed';
  const isAssigned = isStaged && !!riderId;
  const isRapidoStrip = isStaged && !riderId && isRapidoBooked;
  const showPickupCode = isStaged;
  const displayName = riderName || 'Rider';
  const assignedLabel = riderName ? `Assigned: ${riderName}` : 'Assigned';
  const earning =
    typeof riderEarning === 'number' && Number.isFinite(riderEarning) ? riderEarning : 0;

  if (isOutForDelivery) {
    return (
      <div data-testid="rider-strip" className="space-y-2">
        <div
          data-testid="ofd-rider-status"
          className="flex items-start gap-2 rounded-lg border border-blue-200 bg-blue-50 px-3.5 py-2.5 text-xs text-blue-900"
        >
          <Bike size={16} className="shrink-0 mt-0.5 text-blue-600" />
          <div className="min-w-0">
            <p className="font-bold text-blue-950">Rider Status</p>
            <p className="mt-0.5 font-medium break-words">
              {riderId
                ? `Rider: ${displayName}${riderPhone ? ` (${riderPhone})` : ''} • Out for Delivery`
                : isRapidoBooked
                  ? 'Rapido • Out for Delivery'
                  : 'Not assigned • Out for Delivery'}
            </p>
          </div>
        </div>
      </div>
    );
  }

  if (!isStaged && !isConfirmed) return null;

  return (
    <div data-testid="rider-strip" className="space-y-2">
      {isAssigned ? (
        <>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className="w-full min-h-14 flex items-center justify-between gap-2 rounded-lg bg-order-strip-assigned px-3.5 text-white text-sm font-semibold text-left transition-opacity hover:opacity-95"
          >
            <span className="flex items-center gap-2 min-w-0">
              <Bike size={16} className="shrink-0" />
              <span className="truncate">{assignedLabel}</span>
            </span>
            <span className="flex items-center gap-1.5 shrink-0 text-xs font-semibold">
              <Eye size={15} className="shrink-0" />
              <span>View</span>
            </span>
          </button>
          {expanded && (
            <div className="rounded-lg border border-order-panel-border bg-white px-3 py-2 text-xs text-order-detail space-y-1">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-order-detail">{displayName}</span>
                {riderPhone ? (
                  <a
                    href={`tel:${riderPhone}`}
                    className="font-semibold text-order-detail hover:underline tabular-nums"
                  >
                    {riderPhone}
                  </a>
                ) : (
                  <span className="text-slate-500">Phone unavailable</span>
                )}
              </div>
              {earning > 0 && (
                <p className="text-[11px] font-semibold text-order-detail tabular-nums">
                  Rider earns ₹{earning}
                </p>
              )}
              {riderOnline === false && (
                <p className="text-[11px] font-semibold text-amber-800">
                  {isBatchedTrip ? 'Rider offline — trip won’t dispatch' : 'Rider offline'}
                </p>
              )}
            </div>
          )}
        </>
      ) : isRapidoStrip ? (
        <>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className="w-full min-h-14 flex items-center justify-between gap-2 rounded-lg bg-order-strip-assigned px-3.5 text-white text-sm font-semibold text-left transition-opacity hover:opacity-95"
          >
            <span className="flex items-center gap-2 min-w-0">
              <Bike size={16} className="shrink-0" />
              <span className="truncate">Rapido booked</span>
            </span>
            <span className="flex items-center gap-1.5 shrink-0 text-xs font-semibold">
              <Eye size={15} className="shrink-0" />
              <span>View</span>
            </span>
          </button>
          {expanded && (
            <div className="rounded-lg border border-order-panel-border bg-white px-3 py-2 text-[11px] text-order-detail">
              No in-app rider — handled via Rapido.
            </div>
          )}
        </>
      ) : (
        <>
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className="w-full min-h-14 flex items-center justify-between gap-2 rounded-lg bg-order-strip-unassigned px-3.5 text-white text-sm font-semibold text-left transition-opacity hover:opacity-95"
          >
            <span className="flex items-center gap-2 min-w-0">
              <AlertTriangle size={16} className="shrink-0" />
              <span className="truncate">Unassigned</span>
            </span>
            <span className="flex items-center gap-1.5 shrink-0 text-xs font-semibold">
              <Eye size={15} className="shrink-0" />
              <span>View</span>
            </span>
          </button>
          {expanded && (
            <div className="rounded-lg border border-order-panel-border bg-white px-3 py-2 text-[11px] text-order-detail">
              Riders accept broadcast offers in the rider app. Use Dispatch or Rapido below if needed.
            </div>
          )}
        </>
      )}

      {showPickupCode && (
        <div
          className="grid grid-cols-[minmax(0,1fr)_120px] gap-2 items-stretch"
          data-testid="pickup-rapido-row"
        >
          <div className="min-w-0 min-h-[46px]">
            <PickupCodePanel orderId={orderId} orderStatus={orderStatus} />
          </div>
          {rapidoSlot}
        </div>
      )}

      {isConfirmed && rapidoSlot && <div className="flex justify-end min-w-0">{rapidoSlot}</div>}
    </div>
  );
}

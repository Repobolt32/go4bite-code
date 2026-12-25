'use client';

import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Bike, User } from 'lucide-react';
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
}

export default function RiderPanel({
  orderId,
  orderStatus,
  riderId: initialRiderId,
  riderPhone: initialRiderPhone,
  onPresence,
  variant = 'default',
  isBatchedTrip = false,
}: RiderPanelProps) {
  const [riderId, setRiderId] = useState<string | null>(initialRiderId);
  const [riderPhone, setRiderPhone] = useState<string | null>(initialRiderPhone);
  const [riderName, setRiderName] = useState<string | null>(null);
  // null = unknown (fail open: no chip, actions enabled)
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

    // Fail open: presence stays null (no chip, actions enabled) when the
    // lookup fails, returns 404/null, or aborts on timeout.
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

  if (variant === 'strip') {
    const showPickupCode =
      orderStatus === 'preparing' || orderStatus === 'ready';

    if (!riderId) {
      return (
        <div className="space-y-1.5" data-testid="rider-strip">
          <button
            type="button"
            onClick={() => setExpanded((prev) => !prev)}
            aria-expanded={expanded}
            className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-order-strip-unassigned text-white text-xs font-semibold text-left transition-opacity hover:opacity-95"
          >
            <span className="flex items-center gap-2 min-w-0">
              <AlertTriangle size={15} className="shrink-0" />
              <span className="truncate">Rider: Not Assigned (Tap to Assign)</span>
            </span>
          </button>
          {expanded && (
            <div className="rounded-xl border border-order-danger-border bg-order-panel-bg px-3 py-2 text-[11px] text-order-ink">
              Riders accept broadcast offers in the rider app. Use Manual dispatch or Book Rapido below if needed.
            </div>
          )}
          {showPickupCode && (
            <PickupCodePanel orderId={orderId} orderStatus={orderStatus} />
          )}
        </div>
      );
    }

    const displayName = riderName || 'Rider';
    const displayPhone = riderPhone || 'assigned';
    return (
      <div className="space-y-1.5" data-testid="rider-strip">
        <button
          type="button"
          onClick={() => setExpanded((prev) => !prev)}
          aria-expanded={expanded}
          className="w-full flex items-center justify-between gap-2 px-3.5 py-2.5 rounded-xl bg-order-strip-assigned text-white text-xs font-semibold text-left transition-opacity hover:opacity-95"
        >
          <span className="flex items-center gap-2 min-w-0">
            <Bike size={15} className="shrink-0" />
            <span className="truncate">
              Rider Assigned: {displayName} ({displayPhone})
            </span>
          </span>
          <span className="flex items-center gap-1.5 shrink-0">
            {riderOnline === false && (
              <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-900 text-[10px] font-bold uppercase">
                Offline
              </span>
            )}
            <span className="text-[11px] font-medium text-white/90 underline underline-offset-2">
              Tap to view
            </span>
          </span>
        </button>
        {expanded && (
          <div className="rounded-xl border border-slate-200/80 bg-order-panel-bg px-3 py-2 text-xs text-order-ink space-y-1">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold">{displayName}</span>
              {riderPhone ? (
                <a
                  href={`tel:${riderPhone}`}
                  className="font-semibold text-order-cta hover:underline"
                >
                  {riderPhone}
                </a>
              ) : (
                <span className="text-order-muted">Phone unavailable</span>
              )}
            </div>
            {riderOnline === false && (
              <p className="text-[11px] font-semibold text-amber-800">
                {isBatchedTrip ? 'Rider offline — trip won’t dispatch' : 'Rider offline'}
              </p>
            )}
          </div>
        )}
        {showPickupCode && (
          <PickupCodePanel orderId={orderId} orderStatus={orderStatus} />
        )}
      </div>
    );
  }

  if (!riderId && orderStatus === 'preparing') {
    return (
      <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-amber-50 text-amber-600 border border-amber-100 text-[10px] font-semibold uppercase tracking-wide">
        <Bike size={14} /> Waiting for rider
      </div>
    );
  }

  if (!riderId && orderStatus === 'ready') {
    return (
      <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-red-50 text-red-600 border border-red-100 text-[10px] font-semibold uppercase tracking-wide">
        <Bike size={14} /> No rider — waiting for pickup
      </div>
    );
  }

  if (riderId) {
    if (riderOnline === false) {
      return (
        <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-semibold uppercase tracking-wide">
          <User size={14} />
          {riderName || 'Rider'} — Offline
        </div>
      );
    }
    return (
      <div className="flex items-center gap-2 px-3 py-1.5 rounded-xl bg-green-50 text-green-600 border border-green-100 text-[10px] font-semibold uppercase tracking-wide">
        <User size={14} />
        {riderName || 'Rider'} — {riderPhone || 'assigned'}
      </div>
    );
  }

  return null;
}

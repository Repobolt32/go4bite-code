'use client';

import { useEffect, useRef, useState } from 'react';

const PICKUP_CODE_FETCH_TIMEOUT_MS = 10_000;

interface PickupCodePanelProps {
  orderId: string;
  orderStatus?: string;
}

/**
 * Owner-side single-line pickup code display.
 * Loads the stable pickup code via GET on mount/status transitions and
 * recovers on tab visibility changes without polling every 5 seconds.
 * Renders nothing when no code is active.
 */
export default function PickupCodePanel({ orderId, orderStatus }: PickupCodePanelProps) {
  const [code, setCode] = useState<string | null>(null);
  const lastOrderIdRef = useRef(orderId);

  useEffect(() => {
    if (lastOrderIdRef.current !== orderId) {
      lastOrderIdRef.current = orderId;
      setCode(null);
    }

    let active = true;
    let inFlight = false;
    let activeController: AbortController | null = null;

    const load = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      const controller = new AbortController();
      activeController = controller;
      const timeoutId = setTimeout(() => controller.abort(), PICKUP_CODE_FETCH_TIMEOUT_MS);
      try {
        const res = await fetch(
          `/api/admin/orders/${encodeURIComponent(orderId)}/pickup-code`,
          {
            cache: 'no-store',
            signal: controller.signal,
          },
        );
        if (!active || controller.signal.aborted || !res.ok) return;
        const body = (await res.json()) as {
          success?: boolean;
          data?: { code?: string | null };
        };
        if (!active || controller.signal.aborted || !body?.success) return;
        setCode(body.data?.code ?? null);
      } catch {
        /* transient — visibilitychange or status transition will recover */
      } finally {
        clearTimeout(timeoutId);
        if (activeController === controller) {
          activeController = null;
        }
        inFlight = false;
      }
    };

    void load();

    const onVisible = () => {
      if (document.hidden) return;
      void load();
    };
    document.addEventListener('visibilitychange', onVisible);

    return () => {
      active = false;
      document.removeEventListener('visibilitychange', onVisible);
      activeController?.abort();
    };
  }, [orderId, orderStatus]);

  if (!code) return null;

  return (
    <div
      className="flex min-h-[46px] h-full items-center gap-1.5 rounded-lg border border-order-panel-border bg-white px-3 text-xs text-order-detail"
      data-testid="pickup-code-panel"
    >
      <span className="font-semibold whitespace-nowrap">Pickup Code:</span>
      <span className="font-bold tracking-wide tabular-nums">{code}</span>
    </div>
  );
}

'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { getOrderReturnOtp } from '@/app/actions/returnOtpActions';

interface ReturnOtpPanelProps {
  orderId: string;
}

/**
 * Part C: owner-side handback code. Shows the current 4-digit return code;
 * the server rotates the code once its TTL expires and the panel re-fetches
 * silently when that happens (no visible countdown).
 */
export default function ReturnOtpPanel({ orderId }: ReturnOtpPanelProps) {
  const [otp, setOtp] = useState<string | null>(null);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const inFlightRef = useRef(false);
  const orderRef = useRef(orderId);
  const refreshedForRef = useRef<number | null>(null);

  useEffect(() => {
    orderRef.current = orderId;
    setOtp(null);
    setExpiresAt(null);
    refreshedForRef.current = null;
  }, [orderId]);

  const load = useCallback(async () => {
    if (inFlightRef.current) return;
    inFlightRef.current = true;
    try {
      const res = await getOrderReturnOtp(orderRef.current);
      if (res.success && res.data) {
        setOtp(res.data.otp ?? null);
        setExpiresAt(res.data.expiresAt ?? null);
        refreshedForRef.current = null;
      }
    } catch {
      /* transient — next expiry tick retries */
    } finally {
      inFlightRef.current = false;
    }
  }, []);

  useEffect(() => {
    void load();
  }, [orderId, load]);

  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  const expiresMs = expiresAt ? new Date(expiresAt).getTime() : NaN;
  const hasExpiry = Number.isFinite(expiresMs);
  const secsLeft = hasExpiry ? Math.max(0, Math.ceil((expiresMs - now) / 1000)) : 0;

  useEffect(() => {
    if (!hasExpiry || secsLeft > 0) return;
    if (refreshedForRef.current === expiresMs) return;
    refreshedForRef.current = expiresMs;
    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    const refresh = async () => {
      if (inFlightRef.current) {
        retryTimer = setTimeout(refresh, 1000);
        return;
      }
      inFlightRef.current = true;
      try {
        const res = await getOrderReturnOtp(orderRef.current);
        if (cancelled) return;
        if (res.success && res.data) {
          setOtp(res.data.otp ?? null);
          setExpiresAt(res.data.expiresAt ?? null);
          refreshedForRef.current = null;
          const nextExpiryMs = res.data.expiresAt
            ? new Date(res.data.expiresAt).getTime()
            : NaN;
          // The server can return the same expired code when its clock is
          // behind this client or rotation failed. State then does not change,
          // so the effect won't rerun; retry on a timer until a future TTL lands.
          if (Number.isFinite(nextExpiryMs) && nextExpiryMs <= Date.now()) {
            retryTimer = setTimeout(refresh, 2000);
          }
        } else {
          retryTimer = setTimeout(refresh, 2000);
        }
      } catch {
        if (!cancelled) retryTimer = setTimeout(refresh, 2000);
      } finally {
        inFlightRef.current = false;
      }
    };

    void refresh();
    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [hasExpiry, secsLeft, expiresMs]);

  if (!otp) return null;

  return (
    <div
      className="flex-1 min-w-0 min-h-[46px] h-full px-3 rounded-lg bg-white border border-order-panel-border flex items-center gap-1.5 text-xs text-order-detail"
      data-testid="return-otp-panel"
    >
      <span className="font-semibold whitespace-nowrap">Return Code:</span>
      <span
        data-testid="return-otp-code"
        className="font-bold tracking-wide tabular-nums"
      >
        {otp}
      </span>
    </div>
  );
}

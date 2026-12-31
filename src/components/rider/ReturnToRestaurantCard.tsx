'use client';

import { useState } from 'react';
import { Undo2, Navigation, CheckCircle, Phone } from 'lucide-react';
import { buildGoogleMapsDirUrl } from '@/lib/navigation';
import { formatFriendlyId } from '@/lib/formatFriendlyId';
import { verifyReturnHandbackOtp } from '@/app/actions/returnOtpActions';
import RiderCustomerUnavailableCaseCard from './RiderCustomerUnavailableCaseCard';

interface ReturnToRestaurantCardProps {
  orderId: string;
  /** Order identity for the handback; every field is optional/nullable. */
  friendlyId?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  cancelReason?: string | null;
  customerHelpMessage?: string | null;
  totalAmount?: number | null;
  cancelledBy?: string | null;
  restoLat: number | null;
  restoLng: number | null;
  sessionToken: string;
  onVerified?: () => void;
}

/**
 * Part C: shown to the rider after the customer cancels post-pickup. Directs
 * them back to the restaurant to hand the food back.
 */
export default function ReturnToRestaurantCard({
  orderId,
  friendlyId,
  customerName,
  customerPhone,
  cancelReason,
  customerHelpMessage,
  totalAmount,
  cancelledBy,
  restoLat,
  restoLng,
  sessionToken,
  onVerified,
}: ReturnToRestaurantCardProps) {
  const hasCoords =
    restoLat != null && restoLng != null && Number.isFinite(restoLat) && Number.isFinite(restoLng);
  const href = hasCoords ? buildGoogleMapsDirUrl({ lat: restoLat, lng: restoLng }) : '#';

  const displayName = customerName?.trim() || 'Name unavailable';
  const displayPhone = customerPhone?.trim() || null;
  const displayReason = cancelReason?.trim() || null;
  const displayHelpMessage = customerHelpMessage?.trim() || null;
  const displayTotal =
    totalAmount != null && Number.isFinite(totalAmount) ? totalAmount : null;

  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);

  const submit = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await verifyReturnHandbackOtp(sessionToken, orderId, code.trim());
      if (res.success) {
        setDone(true);
        onVerified?.();
      } else setError(res.error || 'Verification failed');
    } catch {
      setError('Network error — try again');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="bg-[#2C2C2C] border border-[#E23744]/40 rounded-2xl p-6 mb-4">
      <div className="flex items-center gap-4 mb-4">
        <div className="w-12 h-12 bg-[#E23744]/15 rounded-2xl flex items-center justify-center text-[#E23744]">
          <Undo2 size={24} />
        </div>
        <div>
          <h4 className="text-sm font-semibold tracking-wide text-white">Return to restaurant</h4>
          <p className="text-xs font-medium text-[#9C9C9C] tracking-wide mt-0.5">
            Order cancelled after pickup — hand the food back.
          </p>
        </div>
      </div>

      <div className="mb-4 rounded-xl bg-[#252525] border border-[#363636] p-4 space-y-2">
        <div className="flex items-center justify-between gap-3 text-xs font-semibold">
          <span className="text-[#9C9C9C] font-medium tracking-wide">Order</span>
          <span data-testid={`return-order-id-${orderId}`} className="text-white font-mono">
            {formatFriendlyId(friendlyId, orderId)}
          </span>
        </div>
        <div className="flex items-center justify-between gap-3 text-xs font-semibold">
          <span className="text-[#9C9C9C] font-medium tracking-wide">Customer</span>
          <span data-testid={`return-customer-${orderId}`} className="text-white text-right">
            {displayName}
          </span>
        </div>
        <div className="flex items-center justify-between gap-3 text-xs font-semibold">
          <span className="text-[#9C9C9C] font-medium tracking-wide">Phone</span>
          {displayPhone ? (
            <a
              data-testid={`return-phone-${orderId}`}
              href={`tel:${displayPhone}`}
              className="text-[#3AB757] font-bold flex items-center gap-1.5 hover:underline"
            >
              <Phone size={12} /> {displayPhone}
            </a>
          ) : (
            <span data-testid={`return-phone-${orderId}`} className="text-[#696969]">
              Phone unavailable
            </span>
          )}
        </div>
        {displayTotal != null && (
          <div className="flex items-center justify-between gap-3 text-xs font-semibold">
            <span className="text-[#9C9C9C] font-medium tracking-wide">Order total</span>
            <span data-testid={`return-total-${orderId}`} className="text-white">
              ₹{displayTotal}
            </span>
          </div>
        )}
        {displayReason && (
          <p data-testid={`return-cancel-reason-${orderId}`} className="text-xs text-[#D4D4D4] pt-1">
            <span className="text-[#9C9C9C] font-medium">Reason: </span>
            {displayReason}
          </p>
        )}
        {displayHelpMessage && (
          <p data-testid={`return-help-message-${orderId}`} className="text-xs text-[#D4D4D4]">
            <span className="text-[#9C9C9C] font-medium">Customer note: </span>
            {displayHelpMessage}
          </p>
        )}
      </div>

      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        data-testid={`return-nav-${orderId}`}
        className="w-full py-4 bg-[#252525] border border-[#363636] hover:bg-[#2C2C2C] text-white rounded-xl font-semibold uppercase tracking-wider text-xs flex items-center justify-center gap-2 transition-colors"
      >
        <Navigation size={16} /> Navigate to restaurant
      </a>

      {cancelledBy === 'customer_unreachable' && (
        <RiderCustomerUnavailableCaseCard orderId={orderId} sessionToken={sessionToken} />
      )}

      <div className="mt-4">
        {done ? (
          <p
            data-testid={`return-otp-done-${orderId}`}
            className="text-sm font-semibold text-[#3AB757] text-center py-3 bg-[#3AB757]/10 border border-[#3AB757]/20 rounded-xl"
          >
            Handback recorded — waiting for restaurant confirmation
          </p>
        ) : (
          <div className="space-y-3">
            <input
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 10))}
              placeholder="Enter handback code"
              aria-label="Handback code"
              maxLength={10}
              data-testid={`return-otp-input-${orderId}`}
              className="w-full py-4 px-4 bg-[#1C1C1C] border border-[#363636] rounded-xl text-white text-center text-2xl tracking-[0.3em] outline-none focus:border-[#3AB757] placeholder:text-[#696969] placeholder:text-base placeholder:tracking-normal"
            />
            {error && <p className="text-xs text-[#E23744] text-center">{error}</p>}
            <button
              onClick={submit}
              disabled={busy}
              data-testid={`return-otp-submit-${orderId}`}
              className="w-full py-4 bg-[#3AB757] hover:bg-[#2b9241] text-white rounded-xl font-semibold uppercase tracking-wider text-xs flex items-center justify-center gap-2 transition-all disabled:opacity-50"
            >
              {busy ? (
                <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
              ) : (
                <>
                  <CheckCircle size={16} /> Verify handback
                </>
              )}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

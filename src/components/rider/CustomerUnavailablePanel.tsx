'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AlertCircle, CheckCircle, Clock, Phone, Upload } from 'lucide-react';
import { restaurant } from '../../../config/restaurant';
import {
  recordCustomerArrival,
  recordCustomerCallAttempt,
  startCustomerUnavailableWait,
  uploadCustomerUnavailableEvidence,
  declareCustomerUnavailable,
} from '@/app/actions/customerUnavailableActions';
import type { CustomerUnavailableCaseSummary } from '@/lib/customerUnavailable';

export interface CustomerUnavailablePanelOrder {
  customer_phone?: string | null;
  customer_arrival_at?: string | null;
  customer_call_attempt_count?: number;
  customer_call_last_attempt_at?: string | null;
  customer_unavailable_case?: CustomerUnavailableCaseSummary | null;
}

interface CustomerUnavailablePanelProps {
  orderId: string;
  riderId: string;
  sessionToken: string;
  serverNow?: string | null;
  customerPhone?: string | null;
  arrivalAt?: string | null;
  attemptCount?: number;
  caseSummary?: CustomerUnavailableCaseSummary | null;
}

interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function formatWaitRemaining(seconds: number): string {
  const safe = Math.max(0, seconds);
  const mm = Math.floor(safe / 60);
  const ss = safe % 60;
  return `${mm}:${String(ss).padStart(2, '0')}`;
}

async function cropImageToFile(file: File, crop: CropRect): Promise<File> {
  try {
    if (typeof createImageBitmap !== 'function' || typeof document === 'undefined') return file;
    const bitmap = await createImageBitmap(file);
    const naturalW = bitmap.width;
    const naturalH = bitmap.height;
    if (!naturalW || !naturalH) return file;
    const sx = Math.max(0, Math.round(naturalW * crop.x));
    const sy = Math.max(0, Math.round(naturalH * crop.y));
    const sw = Math.max(1, Math.min(naturalW - sx, Math.round(naturalW * crop.w)));
    const sh = Math.max(1, Math.min(naturalH - sy, Math.round(naturalH * crop.h)));
    const maxDim = 1200;
    const scale = Math.min(1, maxDim / Math.max(sw, sh));
    const outW = Math.max(1, Math.round(sw * scale));
    const outH = Math.max(1, Math.round(sh * scale));
    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d');
    if (!ctx) return file;
    ctx.drawImage(bitmap, sx, sy, sw, sh, 0, 0, outW, outH);
    if (typeof bitmap.close === 'function') bitmap.close();
    const blob = await new Promise<Blob | null>((resolve) => {
      try {
        canvas.toBlob(resolve, 'image/jpeg', 0.85);
      } catch {
        resolve(null);
      }
    });
    if (!blob) return file;
    return new File([blob], 'evidence.jpg', { type: 'image/jpeg' });
  } catch {
    return file;
  }
}

export default function CustomerUnavailablePanel({
  orderId,
  riderId,
  sessionToken,
  serverNow,
  customerPhone,
  arrivalAt: arrivalAtProp,
  attemptCount: attemptCountProp,
  caseSummary: caseSummaryProp,
}: CustomerUnavailablePanelProps) {
  const router = useRouter();
  const [arrivalAt, setArrivalAt] = useState<string | null>(arrivalAtProp ?? null);
  const [attemptCount, setAttemptCount] = useState<number>(attemptCountProp ?? 0);
  const [caseSummary, setCaseSummary] = useState<CustomerUnavailableCaseSummary | null>(
    caseSummaryProp ?? null,
  );
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [problemOpen, setProblemOpen] = useState(false);
  const [clockNowMs, setClockNowMs] = useState<number>(() => Date.now());
  const offsetRef = useRef<number>(0);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [crop, setCrop] = useState<CropRect>({ x: 0, y: 0, w: 1, h: 1 });
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);

  useEffect(() => {
    setArrivalAt(arrivalAtProp ?? null);
  }, [arrivalAtProp]);

  useEffect(() => {
    setAttemptCount((prev) => Math.max(prev, attemptCountProp ?? 0));
  }, [attemptCountProp]);

  useEffect(() => {
    setCaseSummary(caseSummaryProp ?? null);
  }, [caseSummaryProp]);

  useEffect(() => {
    if (serverNow) {
      const parsed = Date.parse(serverNow);
      if (Number.isFinite(parsed)) offsetRef.current = parsed - Date.now();
    }
    setClockNowMs(Date.now() + offsetRef.current);
    const id = setInterval(() => setClockNowMs(Date.now() + offsetRef.current), 1000);
    return () => clearInterval(id);
  }, [serverNow]);

  useEffect(() => {
    return () => {
      if (previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        try {
          URL.revokeObjectURL(previewUrl);
        } catch {
          // ignore
        }
      }
    };
  }, [previewUrl]);

  const waitExpiresMs = caseSummary?.wait_expires_at
    ? Date.parse(caseSummary.wait_expires_at)
    : Number.NaN;
  const waitElapsed = Number.isFinite(waitExpiresMs) && clockNowMs >= waitExpiresMs;
  const remainingSeconds = Number.isFinite(waitExpiresMs)
    ? Math.max(0, Math.ceil((waitExpiresMs - clockNowMs) / 1000))
    : 0;
  const evidenceUploaded = Boolean(caseSummary?.evidence_available);
  const attemptsOk = attemptCount >= 2;
  const waitActive = caseSummary?.status === 'active';
  const declared = caseSummary?.status === 'declared' || caseSummary?.outcome === 'customer_unavailable';

  const handleArrived = async () => {
    if (busy) return;
    setBusy('arrival');
    setError(null);
    try {
      const res = await recordCustomerArrival(sessionToken, orderId, riderId);
      if (!res.success) {
        setError(res.error || 'Could not record arrival.');
        return;
      }
      setArrivalAt(res.data?.arrivalAt ?? new Date().toISOString());
      router.refresh();
    } catch {
      setError('Could not record arrival. Please try again.');
    } finally {
      setBusy(null);
    }
  };

  const handleCallTap = () => {
    if (busy) return;
    setBusy('call');
    setError(null);
    void (async () => {
      try {
        const res = await recordCustomerCallAttempt(sessionToken, orderId, riderId);
        if (res.success && res.data) {
          setAttemptCount((prev) => Math.max(prev + 1, res.data?.attemptCount ?? prev + 1));
        } else if (!res.success) {
          setError(res.error || 'Could not record call attempt.');
        }
      } catch {
        setError('Could not record call attempt.');
      } finally {
        setBusy(null);
      }
    })();
  };

  const handleStartWait = async () => {
    if (busy) return;
    setBusy('wait');
    setError(null);
    try {
      const res = await startCustomerUnavailableWait(sessionToken, orderId, riderId);
      if (!res.success || !res.data) {
        setError(res.error || 'Could not start the wait.');
        return;
      }
      setCaseSummary({
        id: res.data.caseId,
        status: res.data.status,
        outcome: res.data.outcome,
        wait_started_at: res.data.waitStartedAt,
        wait_expires_at: res.data.waitExpiresAt,
        declared_at: res.data.declaredAt,
        resolved_at: res.data.resolvedAt,
        alert_status: res.data.alertStatus,
        alert_state:
          res.data.alertStatus === 'sent'
            ? 'sent'
            : res.data.alertStatus === 'pending' || res.data.alertStatus === 'sending'
              ? 'queued'
              : 'not_sent',
        alert_error: null,
        evidence_available: false,
        evidence_purged: false,
        dispute_status: 'none',
      });
      setProblemOpen(false);
      router.refresh();
    } catch {
      setError('Could not start the wait. Please try again.');
    } finally {
      setBusy(null);
    }
  };

  const handleFileChange = useCallback((file: File | null) => {
    setUploadError(null);
    if (previewUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
      try {
        URL.revokeObjectURL(previewUrl);
      } catch {
        // ignore
      }
    }
    setSelectedFile(file);
    setCrop({ x: 0, y: 0, w: 1, h: 1 });
    if (file && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
      try {
        setPreviewUrl(URL.createObjectURL(file));
      } catch {
        setPreviewUrl(null);
      }
    } else {
      setPreviewUrl(null);
    }
  }, [previewUrl]);

  const handleUpload = async () => {
    if (!selectedFile || uploading) return;
    setUploading(true);
    setUploadError(null);
    try {
      const cropped = await cropImageToFile(selectedFile, crop);
      const formData = new FormData();
      formData.set('sessionToken', sessionToken);
      formData.set('orderId', orderId);
      formData.set('riderId', riderId);
      formData.set('file', cropped);
      const res = await uploadCustomerUnavailableEvidence(formData);
      if (!res.success) {
        setUploadError(res.error || 'Upload failed. Please call the restaurant.');
        return;
      }
      setCaseSummary((prev) =>
        prev ? { ...prev, evidence_available: true, evidence_purged: false } : prev,
      );
      setSelectedFile(null);
      setPreviewUrl(null);
      router.refresh();
    } catch {
      setUploadError('Upload failed. Please call the restaurant.');
    } finally {
      setUploading(false);
    }
  };

  const handleDeclare = async () => {
    if (busy) return;
    setBusy('declare');
    setError(null);
    try {
      const res = await declareCustomerUnavailable(sessionToken, orderId, riderId);
      if (!res.success) {
        setError(res.error || 'Could not complete the declaration.');
        return;
      }
      setCaseSummary((prev) =>
        prev
          ? {
              ...prev,
              status: 'declared',
              outcome: 'customer_unavailable',
              declared_at: res.data?.declaredAt ?? new Date().toISOString(),
            }
          : prev,
      );
      router.refresh();
    } catch {
      setError('Could not complete the declaration. Your delivery is still active — please try again.');
    } finally {
      setBusy(null);
    }
  };

  const callRestaurantHref = restaurant.phone ? `tel:${restaurant.phone}` : null;

  if (!arrivalAt) {
    return (
      <div className="mt-4 pt-4 border-t border-[#363636]" data-testid={`customer-unavailable-${orderId}`}>
        <button
          type="button"
          data-testid={`customer-arrived-btn-${orderId}`}
          onClick={() => void handleArrived()}
          disabled={busy === 'arrival'}
          className="w-full py-3 bg-[#252525] border border-[#363636] hover:bg-[#2C2C2C] text-white rounded-xl font-semibold uppercase tracking-wider text-xs flex items-center justify-center gap-2 transition-colors disabled:opacity-50"
        >
          <CheckCircle size={16} /> {busy === 'arrival' ? 'Recording arrival…' : "I've arrived"}
        </button>
        {error && (
          <p role="alert" data-testid={`customer-unavailable-error-${orderId}`} className="mt-2 text-[11px] text-red-400">
            {error}
          </p>
        )}
      </div>
    );
  }

  return (
    <div
      className="mt-4 pt-4 border-t border-[#363636] space-y-3"
      data-testid={`customer-unavailable-${orderId}`}
    >
      <div className="flex items-center gap-2 text-xs font-semibold text-[#3AB757]">
        <CheckCircle size={14} /> Arrived at customer location
      </div>

      <div className="rounded-xl bg-[#252525] border border-[#363636] p-3 space-y-2">
        <div className="flex items-center justify-between gap-2 text-xs">
          <span className="text-[#9C9C9C] font-medium">Customer phone</span>
          {customerPhone ? (
            <a
              href={`tel:${customerPhone}`}
              data-testid={`customer-call-link-${orderId}`}
              onClick={handleCallTap}
              className="text-[#3AB757] font-bold flex items-center gap-1.5 hover:underline"
            >
              <Phone size={12} /> {customerPhone}
            </a>
          ) : (
            <span className="text-[#696969]">Phone unavailable</span>
          )}
        </div>
        <p data-testid={`customer-attempt-count-${orderId}`} className="text-[11px] text-[#9C9C9C]">
          Call attempts: {attemptCount}
        </p>
      </div>

      {!caseSummary && (
        <div>
          {!problemOpen ? (
            <button
              type="button"
              data-testid={`customer-problem-btn-${orderId}`}
              onClick={() => setProblemOpen(true)}
              className="w-full py-3 bg-[#252525] border border-[#363636] hover:bg-[#2C2C2C] text-[#E23744] rounded-xl font-semibold uppercase tracking-wider text-xs flex items-center justify-center gap-2"
            >
              <AlertCircle size={16} /> Problem
            </button>
          ) : (
            <div className="space-y-2">
              <button
                type="button"
                data-testid={`customer-unavailable-action-btn-${orderId}`}
                onClick={() => void handleStartWait()}
                disabled={busy === 'wait' || attemptCount < 1}
                className="w-full py-3 bg-[#252525] border border-[#E23744]/50 hover:bg-[#2C2C2C] text-[#E23744] rounded-xl font-semibold uppercase tracking-wider text-xs disabled:opacity-50"
              >
                {busy === 'wait' ? 'Starting wait…' : 'Customer unavailable'}
              </button>
              {attemptCount < 1 && (
                <p className="text-[11px] text-[#9C9C9C]">
                  Tap the customer phone number to record at least one call attempt first.
                </p>
              )}
              <button
                type="button"
                onClick={() => setProblemOpen(false)}
                className="w-full py-2 text-[11px] text-[#9C9C9C]"
              >
                Cancel
              </button>
            </div>
          )}
        </div>
      )}

      {caseSummary && waitActive && (
        <div className="rounded-xl bg-[#252525] border border-[#363636] p-3 space-y-2">
          <div className="flex items-center justify-between text-xs font-semibold">
            <span className="text-[#9C9C9C] flex items-center gap-1.5">
              <Clock size={12} /> Wait
            </span>
            <span data-testid={`customer-wait-countdown-${orderId}`} className="text-white font-mono">
              {waitElapsed ? 'Wait complete' : formatWaitRemaining(remainingSeconds)}
            </span>
          </div>
          <p
            data-testid={`customer-alert-status-${orderId}`}
            className={`text-[11px] ${
              caseSummary.alert_state === 'sent'
                ? 'text-[#3AB757]'
                : caseSummary.alert_state === 'queued'
                  ? 'text-amber-400'
                  : 'text-[#E23744]'
            }`}
          >
            {caseSummary.alert_state === 'sent'
              ? 'Restaurant alert sent'
              : caseSummary.alert_state === 'queued'
                ? 'Restaurant alert queued'
                : 'Alert not sent — call the restaurant'}
          </p>
          {caseSummary.alert_state === 'not_sent' && callRestaurantHref && (
            <a
              href={callRestaurantHref}
              data-testid={`customer-alert-call-restaurant-${orderId}`}
              className="text-[11px] text-[#3AB757] underline font-bold"
            >
              Call the restaurant
            </a>
          )}
          <p className="text-[11px] text-[#9C9C9C]">
            You can still deliver the order while waiting.
          </p>
        </div>
      )}

      {caseSummary && waitActive && waitElapsed && !evidenceUploaded && (
        <div className="rounded-xl bg-[#252525] border border-[#363636] p-3 space-y-2">
          <p className="text-xs font-semibold text-white">Call-history screenshot</p>
          {!selectedFile ? (
            <label className="block">
              <span className="sr-only">Choose screenshot</span>
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp,image/avif"
                data-testid={`customer-evidence-input-${orderId}`}
                onChange={(e) => handleFileChange(e.target.files?.[0] ?? null)}
                className="block w-full text-xs text-[#9C9C9C]"
              />
            </label>
          ) : (
            <>
              {previewUrl && (
                <img
                  src={previewUrl}
                  alt="Selected call-history screenshot"
                  className="max-h-40 rounded-lg border border-[#363636]"
                />
              )}
              <div className="grid grid-cols-2 gap-2 text-[10px] text-[#9C9C9C]">
                <label>
                  Crop left
                  <input
                    type="range"
                    min={0}
                    max={0.8}
                    step={0.05}
                    value={crop.x}
                    data-testid={`customer-crop-x-${orderId}`}
                    onChange={(e) => setCrop((c) => ({ ...c, x: Number(e.target.value), w: Math.min(c.w, 1 - Number(e.target.value)) }))}
                    className="w-full"
                  />
                </label>
                <label>
                  Crop top
                  <input
                    type="range"
                    min={0}
                    max={0.8}
                    step={0.05}
                    value={crop.y}
                    data-testid={`customer-crop-y-${orderId}`}
                    onChange={(e) => setCrop((c) => ({ ...c, y: Number(e.target.value), h: Math.min(c.h, 1 - Number(e.target.value)) }))}
                    className="w-full"
                  />
                </label>
                <label>
                  Crop width
                  <input
                    type="range"
                    min={0.2}
                    max={1}
                    step={0.05}
                    value={crop.w}
                    data-testid={`customer-crop-w-${orderId}`}
                    onChange={(e) => setCrop((c) => ({ ...c, w: Math.min(Number(e.target.value), 1 - c.x) }))}
                    className="w-full"
                  />
                </label>
                <label>
                  Crop height
                  <input
                    type="range"
                    min={0.2}
                    max={1}
                    step={0.05}
                    value={crop.h}
                    data-testid={`customer-crop-h-${orderId}`}
                    onChange={(e) => setCrop((c) => ({ ...c, h: Math.min(Number(e.target.value), 1 - c.y) }))}
                    className="w-full"
                  />
                </label>
              </div>
              <button
                type="button"
                data-testid={`customer-evidence-upload-btn-${orderId}`}
                onClick={() => void handleUpload()}
                disabled={uploading}
                className="w-full py-3 bg-[#252525] border border-[#363636] hover:bg-[#2C2C2C] text-white rounded-xl font-semibold uppercase tracking-wider text-xs flex items-center justify-center gap-2 disabled:opacity-50"
              >
                <Upload size={16} /> {uploading ? 'Uploading…' : 'Upload screenshot'}
              </button>
              <button
                type="button"
                onClick={() => handleFileChange(null)}
                disabled={uploading}
                className="w-full py-2 text-[11px] text-[#9C9C9C]"
              >
                Choose a different image
              </button>
            </>
          )}
          {uploadError && (
            <div role="alert" data-testid={`customer-upload-error-${orderId}`} className="text-[11px] text-red-400 space-y-1">
              <p>{uploadError}</p>
              {callRestaurantHref ? (
                <a
                  href={callRestaurantHref}
                  data-testid={`customer-upload-call-restaurant-${orderId}`}
                  className="text-[#3AB757] underline font-bold"
                >
                  Call the restaurant
                </a>
              ) : (
                <span>Please call the restaurant.</span>
              )}
            </div>
          )}
        </div>
      )}

      {caseSummary && waitActive && waitElapsed && evidenceUploaded && !declared && (
        <div className="space-y-2">
          {!attemptsOk && (
            <p data-testid={`customer-declare-hint-${orderId}`} className="text-[11px] text-[#9C9C9C]">
              Call the customer again — at least 2 attempts are required.
            </p>
          )}
          <button
            type="button"
            data-testid={`customer-declare-btn-${orderId}`}
            onClick={() => void handleDeclare()}
            disabled={busy === 'declare' || !attemptsOk}
            className="w-full py-3 bg-[#E23744] hover:bg-[#CB202D] text-white rounded-xl font-semibold uppercase tracking-wider text-xs disabled:opacity-50"
          >
            {busy === 'declare' ? 'Declaring…' : 'Customer unavailable — cancel order'}
          </button>
        </div>
      )}

      {declared && (
        <p data-testid={`customer-declared-${orderId}`} className="text-xs font-semibold text-[#3AB757]">
          Declared customer unavailable — return the food to the restaurant.
        </p>
      )}

      {error && (
        <p role="alert" data-testid={`customer-unavailable-error-${orderId}`} className="text-[11px] text-red-400">
          {error}
        </p>
      )}
    </div>
  );
}

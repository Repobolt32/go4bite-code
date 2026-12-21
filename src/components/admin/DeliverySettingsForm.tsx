'use client';

import { useEffect, useState } from 'react';
import { getAppSettings, updateAppSettings } from '@/app/actions/settingsActions';
import { getRestaurantSettings, updateOperatingHours } from '@/app/actions/ownerActions';
import {
  calculateDeliveryFee,
} from '@/lib/deliveryFee';
import {
  DEFAULT_RIDER_PAYOUT,
  calculateTripPayout,
  payoutConfigFromRow,
  validateRiderPayoutConfig,
  type RiderPayoutConfig,
} from '@/lib/riderPayout';
import { useToast } from '@/components/ui/ToastProvider';

export default function DeliverySettingsForm() {
  const { push } = useToast();
  const [config, setConfig] = useState<RiderPayoutConfig>(DEFAULT_RIDER_PAYOUT);
  const [openAt, setOpenAt] = useState('');
  const [closeAt, setCloseAt] = useState('');
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    let cancelled = false;
    const failLoad = () => {
      if (cancelled) return;
      setLoadError('Could not load current delivery settings. Reload the page before saving.');
      setLoading(false);
    };
    Promise.all([getAppSettings(), getRestaurantSettings()])
      .then(([appRes, restoRes]) => {
        if (cancelled) return;
        if (!appRes.success || !appRes.data || !restoRes.success || !restoRes.data) {
          failLoad();
          return;
        }
        setConfig(payoutConfigFromRow(appRes.data as Record<string, unknown>));
        const r = restoRes.data as { open_time?: string | null; close_time?: string | null };
        setOpenAt(r.open_time ? r.open_time.slice(0, 5) : '');
        setCloseAt(r.close_time ? r.close_time.slice(0, 5) : '');
        setLoading(false);
      })
      .catch(failLoad);
    return () => { cancelled = true; };
  }, []);

  const setNumericField = (key: 'flatUpTo2Km' | 'perKmAbove2' | 'returnPayPerKm' | 'peakPayAmount') => (
    event: React.ChangeEvent<HTMLInputElement>,
  ) => {
    const raw = event.target.value;
    setConfig((prev) => ({ ...prev, [key]: raw === '' ? NaN : Number(raw) }));
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (loadError) return;
    setError('');
    const validation = validateRiderPayoutConfig(config);
    if (validation) { setError(validation); return; }
    const openNorm = openAt.trim();
    const closeNorm = closeAt.trim();
    if ((openNorm && !/^([01]\d|2[0-3]):([0-5]\d)$/.test(openNorm)) || (closeNorm && !/^([01]\d|2[0-3]):([0-5]\d)$/.test(closeNorm))) {
      setError('Operating hours must use the 24-hour HH:MM format.');
      return;
    }
    if (openNorm !== closeNorm && (!openNorm || !closeNorm)) {
      setError('Both opening and closing times are required together (or leave both blank).');
      return;
    }
    if (openNorm && openNorm === closeNorm) {
      setError('Opening and closing times cannot be identical.');
      return;
    }
    setSubmitting(true);
    try {
      const feeRes = await updateAppSettings({
        delivery_flat_upto_2_km: config.flatUpTo2Km,
        delivery_per_km_above_2: config.perKmAbove2,
        return_pay_enabled: config.returnPayEnabled,
        return_pay_per_km: config.returnPayPerKm,
        peak_pay_enabled: config.peakPayEnabled,
        peak_pay_start: config.peakPayStart || null,
        peak_pay_end: config.peakPayEnd || null,
        peak_pay_amount: config.peakPayAmount,
      });
      if (!feeRes.success) { setError(feeRes.error ?? 'Failed to save delivery settings'); return; }
      const hoursRes = await updateOperatingHours(openNorm || null, closeNorm || null);
      if (!hoursRes.success) { setError(hoursRes.error ?? 'Failed to save operating hours'); return; }
      push('Delivery settings saved.', 'success');
    } catch {
      setError('Failed to save delivery settings');
    } finally {
      setSubmitting(false);
    }
  };

  const controlsDisabled = loading || submitting || !!loadError;
  const previewValid =
    Number.isFinite(config.flatUpTo2Km) &&
    config.flatUpTo2Km > 0 &&
    Number.isFinite(config.perKmAbove2) &&
    config.perKmAbove2 > 0 &&
    (!config.returnPayEnabled || (Number.isFinite(config.returnPayPerKm) && config.returnPayPerKm >= 1));
  const previewPeakPay =
    config.peakPayEnabled &&
    Number.isInteger(config.peakPayAmount) &&
    config.peakPayAmount >= 1 &&
    config.peakPayAmount <= 1000
      ? config.peakPayAmount
      : 0;
  const preview2KmFee = previewValid ? calculateDeliveryFee(2, config) : null;
  const preview2KmTrip = previewValid
    ? calculateTripPayout(2, config, { frozenPeakPay: previewPeakPay })
    : null;
  const preview33KmFee = previewValid ? calculateDeliveryFee(3.3, config) : null;
  const preview33KmTrip = previewValid
    ? calculateTripPayout(3.3, config, { frozenPeakPay: previewPeakPay })
    : null;

  return (
    <form onSubmit={handleSubmit} noValidate className="max-w-xl space-y-4 bg-white p-6 rounded-2xl border border-slate-200">
      <div>
        <h2 className="font-heading text-xl font-bold tracking-tight text-slate-900">Delivery &amp; payouts</h2>
        <p className="mt-1 text-sm text-slate-500">
          Customer delivery charge, rider payout rates, and the hours checkout is open. Changes apply on new orders only.
        </p>
      </div>

      {loadError && (
        <p role="alert" className="text-sm text-red-600 bg-red-50 border border-red-100 p-3 rounded-xl">
          {loadError}
        </p>
      )}

      {error && (
        <p role="alert" className="text-sm text-red-600 bg-red-50 border border-red-100 p-3 rounded-xl">
          {error}
        </p>
      )}

      <label className="block text-xs font-bold uppercase text-slate-500">
        Flat charge up to 2 km (₹)
        <input
          aria-label="Flat charge up to 2 km (₹)"
          type="number"
          min={1}
          max={10000}
          step={1}
          value={Number.isNaN(config.flatUpTo2Km) ? '' : config.flatUpTo2Km}
          onChange={setNumericField('flatUpTo2Km')}
          disabled={controlsDisabled}
          className="w-full mt-1 p-3 border border-slate-200 rounded-xl text-slate-900"
        />
      </label>

      <label className="block text-xs font-bold uppercase text-slate-500">
        Per-km rate above 2 km (₹/km)
        <input
          aria-label="Per-km rate above 2 km (₹/km)"
          type="number"
          min={1}
          max={1000}
          step={1}
          value={Number.isNaN(config.perKmAbove2) ? '' : config.perKmAbove2}
          onChange={setNumericField('perKmAbove2')}
          disabled={controlsDisabled}
          className="w-full mt-1 p-3 border border-slate-200 rounded-xl text-slate-900"
        />
      </label>

      <div className="rounded-xl border border-slate-200 p-4 space-y-3">
        <label className="flex items-center justify-between gap-3 cursor-pointer">
          <div>
            <span className="block text-xs font-bold uppercase text-slate-700">Enable return pay</span>
            <span className="block text-xs text-slate-500">
              Pay riders for the return leg from the final drop back to the restaurant.
            </span>
          </div>
          <input
            aria-label="Enable return pay"
            type="checkbox"
            checked={config.returnPayEnabled}
            onChange={(e) => setConfig((prev) => ({ ...prev, returnPayEnabled: e.target.checked }))}
            disabled={controlsDisabled}
            className="h-5 w-5 rounded border-slate-300 text-primary focus:ring-primary"
          />
        </label>

        <label className="block text-xs font-bold uppercase text-slate-500">
          Return pay rate (₹/km)
          <input
            aria-label="Return pay rate (₹/km)"
            type="number"
            min={1}
            max={1000}
            step={1}
            value={Number.isNaN(config.returnPayPerKm) ? '' : config.returnPayPerKm}
            onChange={setNumericField('returnPayPerKm')}
            disabled={controlsDisabled}
            className="w-full mt-1 p-3 border border-slate-200 rounded-xl text-slate-900"
          />
        </label>
      </div>

      <div className="rounded-xl border border-slate-200 p-4 space-y-3">
        <label className="flex items-center justify-between gap-3 cursor-pointer">
          <div>
            <span className="block text-xs font-bold uppercase text-slate-700">Enable peak pay</span>
            <span className="block text-xs text-slate-500">
              Add a fixed bonus per order placed inside one daily IST peak window.
            </span>
          </div>
          <input
            aria-label="Enable peak pay"
            type="checkbox"
            checked={config.peakPayEnabled}
            onChange={(e) => setConfig((prev) => ({ ...prev, peakPayEnabled: e.target.checked }))}
            disabled={controlsDisabled}
            className="h-5 w-5 rounded border-slate-300 text-primary focus:ring-primary"
          />
        </label>

        <div className="grid grid-cols-2 gap-4">
          <label className="block text-xs font-bold uppercase text-slate-500">
            Peak pay start time
            <input
              aria-label="Peak pay start time"
              type="time"
              value={config.peakPayStart ?? ''}
              onChange={(e) => setConfig((prev) => ({ ...prev, peakPayStart: e.target.value || null }))}
              disabled={controlsDisabled}
              className="w-full mt-1 p-3 border border-slate-200 rounded-xl text-slate-900"
            />
          </label>
          <label className="block text-xs font-bold uppercase text-slate-500">
            Peak pay end time
            <input
              aria-label="Peak pay end time"
              type="time"
              value={config.peakPayEnd ?? ''}
              onChange={(e) => setConfig((prev) => ({ ...prev, peakPayEnd: e.target.value || null }))}
              disabled={controlsDisabled}
              className="w-full mt-1 p-3 border border-slate-200 rounded-xl text-slate-900"
            />
          </label>
        </div>

        <label className="block text-xs font-bold uppercase text-slate-500">
          Peak pay amount (₹/order)
          <input
            aria-label="Peak pay amount (₹/order)"
            type="number"
            min={0}
            max={1000}
            step={1}
            value={Number.isNaN(config.peakPayAmount) ? '' : config.peakPayAmount}
            onChange={setNumericField('peakPayAmount')}
            disabled={controlsDisabled}
            className="w-full mt-1 p-3 border border-slate-200 rounded-xl text-slate-900"
          />
        </label>
      </div>

      {preview2KmFee !== null && preview2KmTrip !== null && preview33KmFee !== null && preview33KmTrip !== null && (
        <div
          data-testid="delivery-rate-preview"
          className="rounded-xl bg-slate-50 border border-slate-200 p-3 text-sm text-slate-700 space-y-1"
        >
          <p className="font-semibold text-slate-900 text-xs uppercase tracking-wide">Live preview</p>
          <p>
            <span className="font-medium">2 km:</span> Customer pays ₹{preview2KmFee} · Rider earns ₹{preview2KmTrip.total}{' '}
            (Base ₹{preview2KmTrip.basePay} + Return ₹{preview2KmTrip.returnPay} + Peak ₹{preview2KmTrip.peakPay})
          </p>
          <p>
            <span className="font-medium">3.3 km:</span> Customer pays ₹{preview33KmFee} · Rider earns ₹{preview33KmTrip.total}{' '}
            (Base ₹{preview33KmTrip.basePay} + Return ₹{preview33KmTrip.returnPay} + Peak ₹{preview33KmTrip.peakPay})
          </p>
        </div>
      )}

      <div className="grid grid-cols-2 gap-4">
        <label className="block text-xs font-bold uppercase text-slate-500">
          Opens at
          <input aria-label="Opens at" type="time" value={openAt} onChange={(e) => setOpenAt(e.target.value)} disabled={controlsDisabled} className="w-full mt-1 p-3 border border-slate-200 rounded-xl text-slate-900" />
        </label>
        <label className="block text-xs font-bold uppercase text-slate-500">
          Closes at
          <input aria-label="Closes at" type="time" value={closeAt} onChange={(e) => setCloseAt(e.target.value)} disabled={controlsDisabled} className="w-full mt-1 p-3 border border-slate-200 rounded-xl text-slate-900" />
        </label>
      </div>
      <p className="text-xs text-slate-400">Leave both time fields blank for always-open.</p>

      <button
        type="submit"
        disabled={controlsDisabled}
        className="inline-flex items-center justify-center rounded-xl bg-primary px-5 py-2.5 text-sm font-bold text-white shadow-lg shadow-primary/20 disabled:opacity-50"
      >
        {submitting ? 'Saving…' : 'Save delivery settings'}
      </button>
    </form>
  );
}

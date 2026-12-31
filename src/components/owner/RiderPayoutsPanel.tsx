'use client';

import { useCallback, useEffect, useState } from 'react';
import { Bike, Check, Clock, AlertCircle, X } from 'lucide-react';
import {
  cancelRiderSettlement,
  confirmRiderSettlement,
  getRiderSettlementOverview,
  reserveRiderSettlement,
  type OwnerSettlementRow,
} from '@/app/actions/settlementActions';

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(amount);
}

function formatMaybeCurrency(amount: number | null | undefined): string {
  return amount == null ? '—' : formatCurrency(Number(amount));
}

function addKnownTotal(acc: number | null, value: number | null | undefined): number | null {
  return acc == null || value == null ? null : acc + Number(value);
}

function formatPeriods(row: OwnerSettlementRow): string {
  const periods = row.pending?.periods ?? [];
  if (periods.length === 0) return '';
  return periods
    .map((p) => `${p.week_start} – ${p.week_end}`)
    .join(', ');
}

export default function RiderPayoutsPanel() {
  const [payouts, setPayouts] = useState<OwnerSettlementRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});

  const loadPayouts = useCallback(async () => {
    const res = await getRiderSettlementOverview();
    if (!res || !res.success) {
      setError(res?.error ?? 'Could not load rider payouts');
      setLoading(false);
      return;
    }
    setPayouts((res.data ?? []) as OwnerSettlementRow[]);
    setError(null);
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadPayouts();
    const interval = setInterval(() => {
      if (!document.hidden) void loadPayouts();
    }, 15_000);
    const onVisible = () => {
      if (!document.hidden) void loadPayouts();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [loadPayouts]);

  const handleReserve = async (row: OwnerSettlementRow) => {
    if (!row.can_reserve || row.pending_settlement_id) {
      setError(row.pending_settlement_id ? 'A pending settlement already exists' : 'No payable activity');
      return;
    }
    const message =
      `Start settlement for ${row.rider_name} — ${formatCurrency(row.outstanding_earnings)} earnings, ` +
      `${formatCurrency(row.unapplied_penalties)} penalties and ${formatCurrency(row.debt_outstanding)} debt ` +
      `reserved; pay ${formatCurrency(row.cash_payable)} outside Go4Bite, then confirm here.`;
    if (!confirm(message)) return;

    setBusyId(row.rider_id);
    setError(null);
    const result = await reserveRiderSettlement({
      riderId: row.rider_id,
      notes: notes[row.rider_id] || undefined,
    });
    if (!result.success) {
      setError(result.error || 'Failed to reserve settlement');
    } else {
      await loadPayouts();
    }
    setBusyId(null);
  };

  const handleConfirm = async (row: OwnerSettlementRow) => {
    const pending = row.pending;
    if (!pending) return;
    if (!confirm(`Confirm you paid ${formatCurrency(pending.cash_amount)} to ${row.rider_name} outside Go4Bite?`)) {
      return;
    }
    setBusyId(row.rider_id);
    setError(null);
    const result = await confirmRiderSettlement({ settlementId: pending.id });
    if (!result.success) {
      setError(result.error || 'Failed to confirm settlement');
    } else {
      await loadPayouts();
    }
    setBusyId(null);
  };

  const handleCancel = async (row: OwnerSettlementRow) => {
    const pending = row.pending;
    if (!pending) return;
    if (!confirm(`Cancel the pending settlement for ${row.rider_name}? Only do this if no money was sent — reserved earnings and penalties will be released.`)) {
      return;
    }
    setBusyId(row.rider_id);
    setError(null);
    const result = await cancelRiderSettlement({ settlementId: pending.id });
    if (!result.success) {
      setError(result.error || 'Failed to cancel settlement');
    } else {
      await loadPayouts();
    }
    setBusyId(null);
  };

  if (loading) {
    return (
      <div className="glass-card p-6 animate-pulse">
        <div className="h-5 w-48 bg-slate-200 rounded mb-4" />
        <div className="h-32 bg-slate-100 rounded-xl" />
      </div>
    );
  }

  if (payouts.length === 0) {
    return (
      <section className="glass-card p-12 text-center">
        {error && (
          <div
            data-testid="payouts-error"
            className="mx-auto mb-4 max-w-md p-3 bg-red-50 border border-red-200 rounded-lg flex items-center justify-center gap-2 text-red-700 text-xs font-bold"
          >
            <AlertCircle size={14} /> {error}
          </div>
        )}
        <Bike size={32} className="mx-auto text-slate-300 mb-3" />
        <p className="text-sm font-bold text-slate-400">No rider payouts this week</p>
        <p className="text-xs text-slate-300 mt-1 max-w-md mx-auto leading-relaxed">
          Riders appear here when they have unpaid earnings, penalties, debt, or settlement activity.
        </p>
      </section>
    );
  }

  const totals = payouts.reduce<{
    deliveries: number;
    basePay: number | null;
    returnPay: number | null;
    peakPay: number | null;
    cancelled: number;
    returns: number;
    outstanding: number;
    penalties: number;
    debt: number;
    payable: number;
    paid: number;
  }>(
    (acc, p) => ({
      deliveries: acc.deliveries + Number(p.period_deliveries ?? 0),
      basePay: addKnownTotal(acc.basePay, p.period_base_pay),
      returnPay: addKnownTotal(acc.returnPay, p.period_return_pay),
      peakPay: addKnownTotal(acc.peakPay, p.period_peak_pay),
      cancelled: acc.cancelled + Number(p.period_cancelled_earnings ?? 0),
      returns: acc.returns + Number(p.period_return_leg_earnings ?? 0),
      outstanding: acc.outstanding + Number(p.outstanding_earnings ?? 0),
      penalties: acc.penalties + Number(p.unapplied_penalties ?? 0),
      debt: acc.debt + Number(p.debt_outstanding ?? 0),
      payable: acc.payable + Number(p.pending ? p.pending_cash ?? 0 : p.cash_payable ?? 0),
      paid: acc.paid + Number(p.period_confirmed_cash ?? 0),
    }),
    { deliveries: 0, basePay: 0, returnPay: 0, peakPay: 0, cancelled: 0, returns: 0, outstanding: 0, penalties: 0, debt: 0, payable: 0, paid: 0 },
  );

  return (
    <section className="glass-card overflow-hidden">
      <div className="p-6 border-b border-slate-100">
        <h3 className="text-sm font-semibold text-slate-400 uppercase tracking-[0.08em] flex items-center gap-3">
          <Bike size={16} /> Rider Settlements
        </h3>
        <p className="mt-1 text-[11px] text-slate-400">
          Balances cover all unpaid periods. Opening Settle reserves the exact amount; confirm only after paying the rider outside Go4Bite.
        </p>
      </div>

      {error && (
        <div
          data-testid="payouts-error"
          className="mx-6 mt-4 p-3 bg-red-50 border border-red-200 rounded-lg flex items-center gap-2 text-red-700 text-xs font-bold"
        >
          <AlertCircle size={14} /> {error}
        </div>
      )}

      <div className="overflow-x-auto">
        <table className="w-full">
          <thead>
            <tr className="border-b border-slate-100">
              <th className="text-left px-6 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Rider</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Orders</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Base pay</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Return pay</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Peak pay</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Cancelled</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Returns</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Outstanding</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Penalty</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Debt</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Final payable</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Paid this week</th>
              <th className="text-center px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Action</th>
            </tr>
          </thead>
          <tbody>
            {payouts.map((p, idx) => {
              const pending = p.pending ?? null;
              const isBusy = busyId === p.rider_id;
              const payable = pending ? Number(pending.cash_amount ?? 0) : Number(p.cash_payable ?? 0);
              return (
                <tr key={p.rider_id} className={`border-b border-slate-50 last:border-0 ${idx % 2 === 0 ? 'bg-white' : 'bg-slate-50/50'}`}>
                  <td className="px-6 py-3">
                    <p className="text-sm font-bold text-slate-800">
                      {p.rider_name}{' '}
                      {p.is_online === false && (
                        <span className="inline-flex items-center text-[9px] font-semibold uppercase tracking-wide text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full align-middle">
                          Offline
                        </span>
                      )}
                    </p>
                    <p className="text-[10px] text-slate-400 font-bold">{p.rider_phone}</p>
                    {Number(p.held_earnings ?? 0) > 0 && (
                      <p data-testid={`held-${p.rider_id}`} className="text-[10px] text-amber-600 font-bold">
                        {formatCurrency(Number(p.held_earnings))} held for review
                      </p>
                    )}
                  </td>
                  <td className="text-right px-4 py-3 text-sm font-bold text-slate-600">{p.period_deliveries}</td>
                  <td data-testid={`base-pay-${p.rider_id}`} className="text-right px-4 py-3 text-sm font-bold text-slate-600">
                    {formatMaybeCurrency(p.period_base_pay)}
                  </td>
                  <td data-testid={`return-pay-${p.rider_id}`} className="text-right px-4 py-3 text-sm font-bold text-slate-600">
                    {formatMaybeCurrency(p.period_return_pay)}
                  </td>
                  <td data-testid={`peak-pay-${p.rider_id}`} className="text-right px-4 py-3 text-sm font-bold text-slate-600">
                    {formatMaybeCurrency(p.period_peak_pay)}
                  </td>
                  <td data-testid={`cancelled-${p.rider_id}`} className="text-right px-4 py-3 text-sm font-bold text-slate-600">
                    {formatCurrency(Number(p.period_cancelled_earnings ?? 0))}
                  </td>
                  <td data-testid={`returns-${p.rider_id}`} className="text-right px-4 py-3 text-sm font-bold text-slate-600">
                    {formatCurrency(Number(p.period_return_leg_earnings ?? 0))}
                  </td>
                  <td data-testid={`outstanding-${p.rider_id}`} className="text-right px-4 py-3 text-sm font-bold text-slate-800">
                    {formatCurrency(Number(p.outstanding_earnings ?? 0))}
                  </td>
                  <td data-testid={`penalty-${p.rider_id}`} className="text-right px-4 py-3 text-sm font-bold text-slate-600">
                    {formatCurrency(Number(p.unapplied_penalties ?? 0))}
                  </td>
                  <td
                    data-testid={`debt-${p.rider_id}`}
                    className={`text-right px-4 py-3 text-sm font-bold ${Number(p.debt_outstanding ?? 0) !== 0 ? 'text-amber-600' : 'text-slate-600'}`}
                  >
                    {formatCurrency(Number(p.debt_outstanding ?? 0))}
                  </td>
                  <td data-testid={`balance-${p.rider_id}`} className="text-right px-4 py-3 text-sm font-semibold text-slate-900">
                    {formatCurrency(payable)}
                  </td>
                  <td data-testid={`paid-${p.rider_id}`} className="text-right px-4 py-3 text-sm font-bold text-slate-600">
                    {Number(p.period_confirmed_cash ?? 0) > 0 ? formatCurrency(Number(p.period_confirmed_cash)) : '—'}
                  </td>
                  <td className="text-center px-4 py-3">
                    {pending ? (
                      <div data-testid={`pending-${p.rider_id}`} className="flex flex-col items-center gap-1.5">
                        <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-amber-700 bg-amber-50 border border-amber-200 px-2 py-1 rounded-full">
                          <Clock size={12} /> Pending {formatCurrency(Number(pending.cash_amount ?? 0))}
                        </span>
                        {formatPeriods(p) && (
                          <span className="text-[9px] text-slate-400 font-semibold">{formatPeriods(p)}</span>
                        )}
                        <div className="flex items-center gap-1">
                          <button
                            data-testid={`pending-confirm-${p.rider_id}`}
                            onClick={() => handleConfirm(p)}
                            disabled={isBusy}
                            className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-white bg-primary hover:bg-primary/90 px-2.5 py-1.5 rounded-full disabled:opacity-50"
                          >
                            <Check size={11} /> Confirm paid
                          </button>
                          <button
                            data-testid={`pending-cancel-${p.rider_id}`}
                            onClick={() => handleCancel(p)}
                            disabled={isBusy}
                            className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-slate-600 bg-slate-100 hover:bg-slate-200 px-2.5 py-1.5 rounded-full disabled:opacity-50"
                          >
                            <X size={11} /> Cancel
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 justify-center">
                        <input
                          type="text"
                          placeholder="Note"
                          value={notes[p.rider_id] || ''}
                          onChange={(e) => setNotes({ ...notes, [p.rider_id]: e.target.value })}
                          className="w-20 sm:w-28 text-xs px-2 py-1.5 border border-slate-200 rounded focus:outline-none focus:border-primary"
                        />
                        <button
                          data-testid={`settle-${p.rider_id}`}
                          onClick={() => handleReserve(p)}
                          disabled={isBusy || !p.can_reserve}
                          className="inline-flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-white bg-primary hover:bg-primary/90 px-3 py-1.5 rounded-full disabled:opacity-50 transition-colors"
                        >
                          {isBusy ? <Clock size={12} className="animate-spin" /> : <Check size={12} />}
                          Settle
                        </button>
                        {p.last_payment_amount != null && (
                          <span className="sr-only">
                            Last paid {formatCurrency(Number(p.last_payment_amount))}
                          </span>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="bg-slate-50 border-t-2 border-slate-200">
              <td className="px-6 py-3 text-xs font-semibold text-slate-600 uppercase">Total</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{totals.deliveries}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatMaybeCurrency(totals.basePay)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatMaybeCurrency(totals.returnPay)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatMaybeCurrency(totals.peakPay)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.cancelled)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.returns)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.outstanding)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.penalties)}</td>
              <td data-testid="total-debt" className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.debt)}</td>
              <td className="text-right px-4 py-3 text-sm font-semibold text-slate-900">{formatCurrency(totals.payable)}</td>
              <td data-testid="total-paid" className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.paid)}</td>
              <td className="px-4 py-3" />
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

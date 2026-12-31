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
import {
  getRiderDebtHistory,
  recordDebtCorrection,
  recordDebtRepayment,
  recordDebtWaiver,
} from '@/app/actions/debtAdjustmentActions';
import {
  DEBT_MOVEMENT_LABELS,
  type DebtReferenceKind,
  type DebtReferenceOption,
  type RiderDebtHistory,
  type RiderDebtMovement,
} from '@/lib/debtAdjustments';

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

function formatDebtCurrency(amount: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(Number(amount) || 0);
}

function newRequestId(): string {
  const randomUUID = globalThis.crypto?.randomUUID;
  if (typeof randomUUID === 'function') return randomUUID.call(globalThis.crypto);
  return `debt-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

type DebtAction = 'repayment' | 'waiver' | 'correction';

function formatRecordedAt(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

const REFERENCE_KIND_LABELS: Record<DebtReferenceKind, string> = {
  entry: 'Debt entry',
  penalty: 'Penalty',
  settlement: 'Settlement',
};

function referenceOptionLabel(option: DebtReferenceOption): string {
  const amount = formatDebtCurrency(Number(option.amount ?? 0));
  if (option.kind === 'entry') {
    const type = option.movement_type
      ? DEBT_MOVEMENT_LABELS[option.movement_type] ?? option.label
      : option.label;
    return `${type} ${amount}`;
  }
  if (option.kind === 'penalty') {
    return `Penalty · ${option.label} · ${amount}`;
  }
  return `${option.label} · ${amount}`;
}

function movementReferenceText(
  movement: RiderDebtMovement,
  references: DebtReferenceOption[],
): string | null {
  const kind: DebtReferenceKind | null =
    movement.reference_kind ?? (movement.original_entry_id ? 'entry' : null);
  const id = movement.reference_id ?? movement.original_entry_id;
  if (!kind || !id) return null;
  const option = references.find((ref) => ref.kind === kind && ref.id === id);
  const label = option ? referenceOptionLabel(option) : `${REFERENCE_KIND_LABELS[kind]} ${id.slice(0, 8)}`;
  return kind === 'entry' ? `Corrects ${label}` : `References ${label}`;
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
  const [debtRider, setDebtRider] = useState<{ riderId: string; name: string } | null>(null);
  const [debtHistory, setDebtHistory] = useState<RiderDebtHistory | null>(null);
  const [debtLoading, setDebtLoading] = useState(false);
  const [debtError, setDebtError] = useState<string | null>(null);
  const [debtAction, setDebtAction] = useState<DebtAction | null>(null);
  const [debtAmount, setDebtAmount] = useState('');
  const [debtReason, setDebtReason] = useState('');
  const [debtNote, setDebtNote] = useState('');
  const [debtReference, setDebtReference] = useState('');
  const [debtReferenceValue, setDebtReferenceValue] = useState('');
  const [debtRequestId, setDebtRequestId] = useState<string | null>(null);
  const [debtSubmitting, setDebtSubmitting] = useState(false);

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

  const loadDebtHistory = useCallback(async (riderId: string) => {
    setDebtLoading(true);
    const result = await getRiderDebtHistory({ riderId });
    if (!result.success || !result.data) {
      setDebtError(result.error || 'Could not load debt history');
      setDebtHistory(null);
    } else {
      setDebtHistory(result.data);
      setDebtError(null);
    }
    setDebtLoading(false);
  }, []);

  const openDebt = async (row: OwnerSettlementRow) => {
    setDebtRider({ riderId: row.rider_id, name: row.rider_name });
    setDebtHistory(null);
    setDebtError(null);
    setDebtAction(null);
    setDebtAmount('');
    setDebtReason('');
    setDebtNote('');
    setDebtReference('');
    setDebtReferenceValue('');
    setDebtRequestId(null);
    await loadDebtHistory(row.rider_id);
  };

  const closeDebt = () => {
    setDebtRider(null);
    setDebtHistory(null);
    setDebtError(null);
    setDebtAction(null);
  };

  const selectDebtAction = (action: DebtAction) => {
    setDebtAction(action);
    setDebtAmount('');
    setDebtReason('');
    setDebtNote('');
    setDebtReference('');
    setDebtReferenceValue('');
    setDebtRequestId(null);
    setDebtError(null);
  };

  const markDebtFormEdited = () => {
    // A changed form is a new user intent; a retry of an unchanged failed
    // submission reuses its request id so a committed retry is idempotent.
    setDebtRequestId(null);
  };

  const submitDebtAdjustment = async () => {
    if (!debtRider || !debtAction) return;
    if (!debtAmount.trim()) {
      setDebtError('Enter an amount');
      return;
    }
    if (debtAction === 'waiver' && !debtReason.trim()) {
      setDebtError('A reason is required to waive debt');
      return;
    }
    if (debtAction === 'correction') {
      if (!debtReason.trim()) {
        setDebtError('A reason is required to correct debt');
        return;
      }
      if (!debtReferenceValue) {
        setDebtError('Select an entry, penalty, or settlement to correct');
        return;
      }
    }
    const requestId = debtRequestId ?? newRequestId();
    setDebtRequestId(requestId);
    setDebtSubmitting(true);
    setDebtError(null);
    let result: Awaited<ReturnType<typeof recordDebtRepayment>>;
    if (debtAction === 'repayment') {
      result = await recordDebtRepayment({
        riderId: debtRider.riderId,
        amount: debtAmount,
        note: debtNote,
        reference: debtReference,
        requestId,
      });
    } else if (debtAction === 'waiver') {
      result = await recordDebtWaiver({
        riderId: debtRider.riderId,
        amount: debtAmount,
        reason: debtReason,
        reference: debtReference,
        requestId,
      });
    } else {
      const [referenceKind, referenceId] = debtReferenceValue.split(':', 2) as [DebtReferenceKind, string];
      result = await recordDebtCorrection({
        riderId: debtRider.riderId,
        amount: debtAmount,
        reason: debtReason,
        referenceKind,
        referenceId,
        reference: debtReference,
        requestId,
      });
    }
    if (!result.success) {
      setDebtError(result.error || `Failed to record ${debtAction}`);
      setDebtSubmitting(false);
      return;
    }
    setDebtAmount('');
    setDebtReason('');
    setDebtNote('');
    setDebtReference('');
    setDebtReferenceValue('');
    setDebtRequestId(null);
    setDebtAction(null);
    await Promise.all([loadDebtHistory(debtRider.riderId), loadPayouts()]);
    setDebtSubmitting(false);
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
                    <div>{formatCurrency(Number(p.debt_outstanding ?? 0))}</div>
                    {Number(p.debt_adjustable ?? p.debt_outstanding ?? 0) !== Number(p.debt_outstanding ?? 0) && (
                      <div data-testid={`debt-adjustable-${p.rider_id}`} className="text-[9px] font-semibold text-slate-400">
                        {formatCurrency(Number(p.debt_adjustable ?? 0))} adjustable
                      </div>
                    )}
                    <button
                      type="button"
                      data-testid={`manage-debt-${p.rider_id}`}
                      onClick={() => void openDebt(p)}
                      className="mt-1 inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-primary hover:underline"
                    >
                      Debt
                    </button>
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

      {debtRider && (
        <div
          data-testid="debt-panel"
          role="dialog"
          aria-label={`Debt adjustments for ${debtRider.name}`}
          className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
        >
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-2xl bg-white p-5 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-slate-800">Debt · {debtRider.name}</h3>
                <p className="text-[11px] text-slate-400">
                  Recorded debt movements are permanent; corrections never rewrite earlier facts.
                </p>
              </div>
              <button
                type="button"
                data-testid="debt-close"
                onClick={closeDebt}
                className="text-xs font-semibold text-slate-500 hover:text-slate-800"
              >
                Close
              </button>
            </div>

            {debtError && (
              <div
                data-testid="debt-error"
                className="mt-3 flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 p-2.5 text-xs font-bold text-red-700"
              >
                <AlertCircle size={14} /> {debtError}
              </div>
            )}

            {debtLoading && !debtHistory ? (
              <div className="mt-4 h-24 animate-pulse rounded-xl bg-slate-100" />
            ) : debtHistory ? (
              <>
                <div className="mt-4 grid grid-cols-3 gap-2 text-center">
                  <div className="rounded-xl bg-slate-50 p-3">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Balance</p>
                    <p data-testid="debt-balance" className="mt-1 text-sm font-bold text-slate-900">
                      {formatDebtCurrency(debtHistory.debt_outstanding)}
                    </p>
                  </div>
                  <div className="rounded-xl bg-slate-50 p-3">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Reserved</p>
                    <p data-testid="debt-reserved" className="mt-1 text-sm font-bold text-amber-700">
                      {formatDebtCurrency(debtHistory.debt_reserved)}
                    </p>
                  </div>
                  <div className="rounded-xl bg-slate-50 p-3">
                    <p className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">Adjustable</p>
                    <p data-testid="debt-adjustable" className="mt-1 text-sm font-bold text-emerald-700">
                      {formatDebtCurrency(debtHistory.debt_adjustable)}
                    </p>
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap gap-2">
                  <button
                    type="button"
                    data-testid="debt-action-repayment"
                    onClick={() => selectDebtAction('repayment')}
                    className="rounded-full bg-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary/90"
                  >
                    Record repayment
                  </button>
                  <button
                    type="button"
                    data-testid="debt-action-waiver"
                    onClick={() => selectDebtAction('waiver')}
                    className="rounded-full bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-200"
                  >
                    Waive debt
                  </button>
                  <button
                    type="button"
                    data-testid="debt-action-correction"
                    onClick={() => selectDebtAction('correction')}
                    className="rounded-full bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-200"
                  >
                    Correct entry
                  </button>
                </div>

                {debtAction && (
                  <div data-testid="debt-form" className="mt-4 rounded-xl border border-slate-200 p-3">
                    <p className="text-xs font-bold text-slate-700">
                      {debtAction === 'repayment'
                        ? 'Record repayment'
                        : debtAction === 'waiver'
                          ? 'Waive debt'
                          : 'Correct entry'}
                    </p>
                    {debtAction === 'correction' && (
                      <p className="mt-0.5 text-[10px] text-slate-400">
                        Use a negative amount to reduce debt or a positive amount to increase it. Earlier entries are never changed.
                      </p>
                    )}
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      <label className="text-[11px] font-semibold text-slate-500">
                        {debtAction === 'correction' ? 'Correction amount (INR, signed)' : 'Amount (INR)'}
                        <input
                          data-testid="debt-amount"
                          type="text"
                          inputMode="decimal"
                          value={debtAmount}
                          onChange={(e) => {
                            setDebtAmount(e.target.value);
                            markDebtFormEdited();
                          }}
                          placeholder="0.00"
                          className="mt-1 block w-full rounded border border-slate-200 px-2 py-1.5 text-xs text-slate-800 focus:border-primary focus:outline-none"
                        />
                      </label>
                      {debtAction === 'repayment' ? (
                        <label className="text-[11px] font-semibold text-slate-500">
                          Note (optional)
                          <input
                            data-testid="debt-note"
                            type="text"
                            value={debtNote}
                            onChange={(e) => {
                              setDebtNote(e.target.value);
                              markDebtFormEdited();
                            }}
                            placeholder="Cash received"
                            className="mt-1 block w-full rounded border border-slate-200 px-2 py-1.5 text-xs text-slate-800 focus:border-primary focus:outline-none"
                          />
                        </label>
                      ) : (
                        <label className="text-[11px] font-semibold text-slate-500">
                          Reason (required)
                          <input
                            data-testid="debt-reason"
                            type="text"
                            value={debtReason}
                            onChange={(e) => {
                              setDebtReason(e.target.value);
                              markDebtFormEdited();
                            }}
                            placeholder={debtAction === 'correction' ? 'Why is this entry corrected?' : 'Why is this debt waived?'}
                            className="mt-1 block w-full rounded border border-slate-200 px-2 py-1.5 text-xs text-slate-800 focus:border-primary focus:outline-none"
                          />
                        </label>
                      )}
                    </div>
                    {debtAction === 'correction' && (
                      <label className="mt-2 block text-[11px] font-semibold text-slate-500">
                        Original entry, penalty, or settlement (required)
                        <select
                          data-testid="debt-reference-select"
                          value={debtReferenceValue}
                          onChange={(e) => {
                            setDebtReferenceValue(e.target.value);
                            markDebtFormEdited();
                          }}
                          className="mt-1 block w-full rounded border border-slate-200 bg-white px-2 py-1.5 text-xs text-slate-800 focus:border-primary focus:outline-none"
                        >
                          <option value="">Select what this correction refers to</option>
                          {(debtHistory?.references ?? []).map((option) => (
                            <option key={`${option.kind}:${option.id}`} value={`${option.kind}:${option.id}`}>
                              {referenceOptionLabel(option)}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <label className="mt-2 block text-[11px] font-semibold text-slate-500">
                      Reference (optional)
                      <input
                        data-testid="debt-reference"
                        type="text"
                        value={debtReference}
                        onChange={(e) => {
                          setDebtReference(e.target.value);
                          markDebtFormEdited();
                        }}
                        placeholder="Receipt, note, or reference"
                        className="mt-1 block w-full rounded border border-slate-200 px-2 py-1.5 text-xs text-slate-800 focus:border-primary focus:outline-none"
                      />
                    </label>
                    <div className="mt-3 flex items-center gap-2">
                      <button
                        type="button"
                        data-testid="debt-submit"
                        onClick={() => void submitDebtAdjustment()}
                        disabled={debtSubmitting}
                        className="inline-flex items-center gap-1 rounded-full bg-primary px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary/90 disabled:opacity-50"
                      >
                        <Check size={12} /> {debtSubmitting ? 'Saving…' : 'Save'}
                      </button>
                      <button
                        type="button"
                        data-testid="debt-form-cancel"
                        onClick={() => selectDebtAction(debtAction)}
                        disabled={debtSubmitting}
                        className="rounded-full bg-slate-100 px-3 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-200 disabled:opacity-50"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                <div data-testid="debt-history" className="mt-5 border-t border-slate-100 pt-3">
                  <p className="text-[10px] font-bold uppercase tracking-wide text-slate-400">
                    Movement history
                  </p>
                  {debtHistory.movements.length === 0 ? (
                    <p data-testid="debt-history-empty" className="mt-2 text-xs text-slate-400">
                      No debt movements
                    </p>
                  ) : (
                    <div className="mt-2 divide-y divide-slate-100">
                      {debtHistory.movements.map((movement) => (
                        <DebtMovementRow
                          key={movement.id}
                          movement={movement}
                          references={debtHistory.references}
                        />
                      ))}
                    </div>
                  )}
                </div>
              </>
            ) : null}
          </div>
        </div>
      )}
    </section>
  );
}

function DebtMovementRow({
  movement,
  references,
}: {
  movement: RiderDebtMovement;
  references: DebtReferenceOption[];
}) {
  const referenceText = movementReferenceText(movement, references);
  const originalEntryId = movement.original_entry_id ?? (movement.reference_kind === 'entry' ? movement.reference_id : null);
  return (
    <div
      data-testid={`debt-movement-${movement.movement_type}`}
      data-original-entry-id={originalEntryId ?? undefined}
      className={`py-2 text-xs ${movement.movement_type === 'correction' ? 'border-l-2 border-amber-300 pl-2' : ''}`}
    >
      <div className="flex justify-between gap-3">
        <span className="font-semibold text-slate-700">
          {movement.movement_type === 'correction' && (
            <span className="mr-1 rounded bg-amber-100 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-amber-700">
              Correction
            </span>
          )}
          {DEBT_MOVEMENT_LABELS[movement.movement_type] ?? movement.movement_type}
          {movement.reason ? <span className="font-normal text-slate-500"> · {movement.reason}</span> : null}
        </span>
        <span
          className={`font-bold ${movement.signed_amount > 0 ? 'text-red-600' : 'text-emerald-600'}`}
        >
          {movement.signed_amount > 0 ? '+' : '−'}
          {formatDebtCurrency(Math.abs(movement.signed_amount))}
        </span>
      </div>
      <div className="mt-0.5 flex flex-wrap justify-between gap-2 text-[10px] text-slate-400">
        <span>
          Balance {formatDebtCurrency(Number(movement.running_balance ?? movement.balance_after ?? 0))}
          {referenceText ? ` · ${referenceText}` : ''}
          {!referenceText && movement.original_entry_id ? ' · Linked to original entry' : ''}
          {movement.settlement_id ? ' · Confirmed settlement' : ''}
          {` · ${movement.recorded_by_role} · ${formatRecordedAt(movement.recorded_at)}`}
        </span>
        {movement.reference ? <span>{movement.reference}</span> : null}
      </div>
    </div>
  );
}

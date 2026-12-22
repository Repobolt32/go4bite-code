'use client';

import { useCallback, useEffect, useState } from 'react';
import { Bike, Check, Clock, AlertCircle } from 'lucide-react';
import { getWeeklyRiderPayouts } from '@/app/actions/ownerActions';
import { settleWeeklyPayout } from '@/app/actions/settlementActions';
import { getCurrentWeekRange } from '@/lib/weekRange';

interface RiderPayout {
  riderId: string;
  riderName: string;
  riderPhone: string;
  isOnline?: boolean | null;
  weekDeliveries: number;
  weekDeliveryFees: number;
  /** Earnings components: delivered + cancelled-after-pickup legs + return legs. */
  deliveredEarnings?: number;
  deliveredBasePay?: number;
  deliveredReturnPay?: number;
  deliveredPeakPay?: number;
  cancelledLegEarnings?: number;
  returnLegEarnings?: number;
  weekTotalDue: number;
  grossEarnings?: number;
  penaltyTotal: number;
  /** Penalties actually deducted by this week's settlement. */
  penaltiesApplied?: number;
  /** Carried debt absorbed by this week's settlement; negative = new debt carried. */
  debtAbsorbed?: number;
  /** Rider-wide penalties the next settlement will deduct. */
  unappliedPenaltyTotal?: number;
  /** riders.outstanding_penalty_debt — positive means the rider owes the owner. */
  outstandingPenaltyDebt?: number;
  isSettled?: boolean;
  settledAmount?: number;
  /** Cash actually handed over for this week (never negative). */
  cashPaid?: number;
  hasSettlement?: boolean;
  settledAt?: string | null;
  balance: number;
  hasPayableActivity: boolean;
}

function formatCurrency(amount: number): string {
  return new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  }).format(amount);
}

function weekBalance(payout: RiderPayout): number {
  return payout.balance ?? (payout.weekTotalDue - (payout.settledAmount ?? 0));
}

/**
 * What the next settlement still deducts before paying cash: carried debt plus
 * every unapplied penalty. Penalties already inside weekTotalDue (confirmed
 * this week) are excluded so they are not counted twice.
 */
function pendingDeductions(payout: RiderPayout): number {
  const debt = Math.max(0, payout.outstandingPenaltyDebt ?? 0);
  const unapplied = Math.max(0, payout.unappliedPenaltyTotal ?? 0);
  const alreadyCounted = Math.max(0, payout.penaltyTotal ?? 0);
  return debt + Math.max(0, unapplied - alreadyCounted);
}

/** Cash this settle action will hand over. A negative week balance is a deficit. */
function cashDue(payout: RiderPayout): number {
  const balance = weekBalance(payout);
  return balance < 0 ? balance : Math.max(0, balance - pendingDeductions(payout));
}

/** The displayed Balance column: a settled week always has nothing remaining. */
function displayedBalance(payout: RiderPayout): number {
  return payout.isSettled ? 0 : cashDue(payout);
}

/**
 * The settlement's deduction columns. Once a settlement exists they show what
 * it actually applied (including penalties confirmed in an earlier week);
 * before that they show what the next settlement will deduct.
 */
function penaltiesForRow(payout: RiderPayout): number {
  return payout.hasSettlement
    ? Math.max(0, payout.penaltiesApplied ?? 0)
    : Math.max(0, payout.unappliedPenaltyTotal ?? 0);
}

function debtForRow(payout: RiderPayout): number {
  return payout.hasSettlement
    ? payout.debtAbsorbed ?? 0
    : Math.max(0, payout.outstandingPenaltyDebt ?? 0);
}

function earningsComponents(payout: RiderPayout): {
  basePay: number;
  returnPay: number;
  peakPay: number;
  cancelled: number;
  returns: number;
} {
  return {
    basePay: payout.deliveredBasePay ?? payout.deliveredEarnings ?? payout.weekDeliveryFees ?? 0,
    returnPay: payout.deliveredReturnPay ?? 0,
    peakPay: payout.deliveredPeakPay ?? 0,
    cancelled: payout.cancelledLegEarnings ?? 0,
    returns: payout.returnLegEarnings ?? 0,
  };
}

export default function RiderPayoutsPanel() {
  const [payouts, setPayouts] = useState<RiderPayout[]>([]);
  const [loading, setLoading] = useState(true);
  const [settlingId, setSettlingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [weekRange, setWeekRange] = useState<{ weekStart: string; weekEnd: string } | null>(null);

  useEffect(() => {
    setWeekRange(getCurrentWeekRange());
  }, []);

  const loadPayouts = useCallback(async () => {
    const res = await getWeeklyRiderPayouts();
    if (!res || !res.success) {
      setError(res?.error ?? 'Could not load rider payouts');
      setLoading(false);
      return;
    }
    setPayouts(res.data ?? []);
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

  const handleSettle = async (payout: RiderPayout) => {
    const { weekStart: activeWeekStart, weekEnd: activeWeekEnd } =
      weekRange ?? getCurrentWeekRange();
    const balance = weekBalance(payout);
    const deductions = pendingDeductions(payout);
    const cash = Math.max(0, balance - deductions);
    const weekPenalties = Math.max(0, payout.penaltyTotal ?? 0);
    // A penalty-only or owed week pays ₹0 cash but must still be settleable so
    // the penalties are applied and the shortfall is recorded as carried debt.
    if (!payout.hasPayableActivity || payout.isSettled) {
      setError('Already settled for this window');
      return;
    }
    const message = deductions > 0
      ? cash > 0
        ? `Settle ${payout.riderName} — ${formatCurrency(deductions)} in penalties and carried debt will be deducted, leaving ${formatCurrency(cash)} due this week?`
        : `Settle ${payout.riderName} — ${formatCurrency(deductions)} in penalties and carried debt will be deducted; no cash will be paid?`
      : cash > 0
        ? `Settle ${payout.riderName} — remaining ${formatCurrency(cash)} due this week?`
        : weekPenalties > 0
          ? `Settle ${payout.riderName} — ${formatCurrency(weekPenalties)} in penalties will be deducted and no cash will be paid?`
          : `Settle ${payout.riderName} — this week's net is ${formatCurrency(balance)}; settle will apply earnings against carried debt?`;
    if (!confirm(message)) {
      return;
    }

    setSettlingId(payout.riderId);
    setError(null);

    const result = await settleWeeklyPayout({
      riderId: payout.riderId,
      weekStart: activeWeekStart,
      weekEnd: activeWeekEnd,
      notes: notes[payout.riderId] || undefined,
    });

    if (!result.success) {
      setError(result.error || 'Failed to settle');
    } else {
      await loadPayouts();
    }
    setSettlingId(null);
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
          The table lists only orders delivered by an assigned rider this week (Mon–Sun IST).
          Self-dispatched and Rapido orders have no rider payout and never appear here.
        </p>
      </section>
    );
  }

  const totals = payouts.reduce(
    (acc, p) => {
      const earnings = earningsComponents(p);
      return {
        deliveries: acc.deliveries + p.weekDeliveries,
        basePay: acc.basePay + earnings.basePay,
        returnPay: acc.returnPay + earnings.returnPay,
        peakPay: acc.peakPay + earnings.peakPay,
        cancelled: acc.cancelled + earnings.cancelled,
        returns: acc.returns + earnings.returns,
        penalties: acc.penalties + penaltiesForRow(p),
        debt: acc.debt + debtForRow(p),
        paid: acc.paid + (p.cashPaid ?? p.settledAmount ?? 0),
        balance: acc.balance + displayedBalance(p),
      };
    },
    { deliveries: 0, basePay: 0, returnPay: 0, peakPay: 0, cancelled: 0, returns: 0, penalties: 0, debt: 0, paid: 0, balance: 0 }
  );

  return (
    <section className="glass-card overflow-hidden">
      <div className="p-6 border-b border-slate-100">
        <h3 className="text-sm font-semibold text-slate-400 uppercase tracking-[0.08em] flex items-center gap-3">
          <Bike size={16} /> Rider Payouts (This Week)
        </h3>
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
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Penalty</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Debt</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Final payable</th>
              <th className="text-right px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Cash paid</th>
              <th className="text-center px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">Action</th>
            </tr>
          </thead>
          <tbody>
            {payouts.map((p, idx) => {
              const isSettled = p.isSettled || false;
              const earnings = earningsComponents(p);
              const penalties = penaltiesForRow(p);
              const debt = debtForRow(p);
              return (
                <tr key={p.riderId} className={`border-b border-slate-50 last:border-0 ${idx % 2 === 0 ? 'bg-white' : 'bg-slate-50/50'}`}>
                  <td className="px-6 py-3">
                    <p className="text-sm font-bold text-slate-800">
                      {p.riderName}{' '}
                      {p.isOnline === false && (
                        <span className="inline-flex items-center text-[9px] font-semibold uppercase tracking-wide text-amber-700 bg-amber-50 border border-amber-200 px-2 py-0.5 rounded-full align-middle">
                          Offline
                        </span>
                      )}
                    </p>
                    <p className="text-[10px] text-slate-400 font-bold">{p.riderPhone}</p>
                  </td>
                  <td className="text-right px-4 py-3 text-sm font-bold text-slate-600">{p.weekDeliveries}</td>
                  <td
                    data-testid={`base-pay-${p.riderId}`}
                    className="text-right px-4 py-3 text-sm font-bold text-slate-600"
                  >
                    {formatCurrency(earnings.basePay)}
                  </td>
                  <td
                    data-testid={`return-pay-${p.riderId}`}
                    className="text-right px-4 py-3 text-sm font-bold text-slate-600"
                  >
                    {formatCurrency(earnings.returnPay)}
                  </td>
                  <td
                    data-testid={`peak-pay-${p.riderId}`}
                    className="text-right px-4 py-3 text-sm font-bold text-slate-600"
                  >
                    {formatCurrency(earnings.peakPay)}
                  </td>
                  <td
                    data-testid={`cancelled-${p.riderId}`}
                    className="text-right px-4 py-3 text-sm font-bold text-slate-600"
                  >
                    {formatCurrency(earnings.cancelled)}
                  </td>
                  <td
                    data-testid={`returns-${p.riderId}`}
                    className="text-right px-4 py-3 text-sm font-bold text-slate-600"
                  >
                    {formatCurrency(earnings.returns)}
                  </td>
                  <td
                    data-testid={`penalty-${p.riderId}`}
                    title={p.hasSettlement
                      ? 'Penalties applied in this settlement'
                      : 'Penalties the next settlement will apply'}
                    className="text-right px-4 py-3 text-sm font-bold text-slate-600"
                  >
                    {formatCurrency(penalties)}
                  </td>
                  <td
                    data-testid={`debt-${p.riderId}`}
                    title={p.hasSettlement
                      ? 'Carried debt absorbed by this settlement (negative means new debt carried forward)'
                      : 'Outstanding debt the next settlement will deduct'}
                    className={`text-right px-4 py-3 text-sm font-bold ${
                      debt !== 0 ? 'text-amber-600' : 'text-slate-600'
                    }`}
                  >
                    {formatCurrency(debt)}
                  </td>
                  <td
                    data-testid={`balance-${p.riderId}`}
                    className="text-right px-4 py-3 text-sm font-semibold text-slate-900"
                  >
                    {formatCurrency(displayedBalance(p))}
                  </td>
                  <td
                    data-testid={`paid-${p.riderId}`}
                    className="text-right px-4 py-3 text-sm font-bold text-slate-600"
                  >
                    {p.hasSettlement ? formatCurrency(p.cashPaid ?? p.settledAmount ?? 0) : '—'}
                  </td>
                  <td className="text-center px-4 py-3">
                    {isSettled ? (
                      <span className="inline-flex items-center gap-1 text-[10px] font-semibold uppercase tracking-wide text-emerald-600 bg-emerald-50 px-3 py-1.5 rounded-full">
                        <Check size={12} /> Settled
                      </span>
                    ) : (
                      <div className="flex items-center gap-2 justify-center">
                        <input
                          type="text"
                          placeholder="Note"
                          value={notes[p.riderId] || ''}
                          onChange={(e) => setNotes({ ...notes, [p.riderId]: e.target.value })}
                          className="w-20 sm:w-28 text-xs px-2 py-1.5 border border-slate-200 rounded focus:outline-none focus:border-primary"
                        />
                        <button
                          onClick={() => handleSettle(p)}
                          disabled={settlingId === p.riderId || !p.hasPayableActivity}
                          className="inline-flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-white bg-primary hover:bg-primary/90 px-3 py-1.5 rounded-full disabled:opacity-50 transition-colors"
                        >
                          {settlingId === p.riderId ? (
                            <Clock size={12} className="animate-spin" />
                          ) : (
                            <Check size={12} />
                          )}
                          Settle
                        </button>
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
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.basePay)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.returnPay)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.peakPay)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.cancelled)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.returns)}</td>
              <td className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.penalties)}</td>
              <td data-testid="total-debt" className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.debt)}</td>
              <td className="text-right px-4 py-3 text-sm font-semibold text-slate-900">{formatCurrency(totals.balance)}</td>
              <td data-testid="total-paid" className="text-right px-4 py-3 text-xs font-semibold text-slate-600">{formatCurrency(totals.paid)}</td>
              <td className="px-4 py-3" />
            </tr>
          </tfoot>
        </table>
      </div>
    </section>
  );
}

export interface SettlementItem {
  id: string;
  kind: 'earning' | 'penalty' | 'debt_recovery';
  amount: number;
  earning_id?: string;
  source_kind?: 'delivery' | 'cancelled_after_pickup' | 'return_leg';
  source_id?: string;
  order_id?: string | null;
  earned_at?: string | null;
  base_pay?: number | null;
  return_pay?: number | null;
  peak_pay?: number | null;
  components_known?: boolean;
  needs_review?: boolean;
  penalty_return_id?: string;
  confirmed_at?: string | null;
  penalty_reason?: string | null;
}

export interface SettlementPeriodCoverage {
  week_start: string;
  week_end: string;
  amount: number;
}

export interface SettlementRequestSnapshot {
  id: string;
  rider_id: string;
  status: 'pending' | 'confirmed' | 'cancelled';
  origin: 'live' | 'legacy_cutover';
  legacy_settlement_id: string | null;
  earnings_total: number;
  penalties_total: number;
  debt_in: number;
  debt_recovered: number;
  debt_reserved?: number;
  debt_out: number;
  cash_amount: number;
  notes: string | null;
  created_at: string;
  confirmed_at: string | null;
  confirmed_by: string | null;
  cancelled_at: string | null;
  payment: { id: string; amount: number; confirmed_at: string; confirmed_by: string | null } | null;
  items: SettlementItem[];
  periods: SettlementPeriodCoverage[];
}

export interface RiderSettlementPosition {
  rider_id: string;
  outstanding_earnings: number;
  held_earnings: number;
  held_count: number;
  earnings_by_kind: {
    delivery: number;
    cancelled_after_pickup: number;
    return_leg: number;
  };
  unapplied_penalties: number;
  debt_outstanding: number;
  debt_reserved?: number;
  debt_adjustable?: number;
  cash_payable: number;
  pending: SettlementRequestSnapshot | null;
  last_payment: {
    id: string;
    settlement_id: string;
    amount: number;
    confirmed_at: string;
    confirmed_by: string | null;
  } | null;
  confirmed_paid_total: number;
  confirmed_payments_count: number;
}

export interface RiderLedgerEntry {
  id: string;
  source_kind: 'delivery' | 'cancelled_after_pickup' | 'return_leg';
  source_id: string;
  order_id: string | null;
  reference: string | null;
  earned_at: string | null;
  amount: number | null;
  base_pay: number | null;
  return_pay: number | null;
  peak_pay: number | null;
  components_known: boolean;
  needs_review: boolean;
  review_reason: string | null;
  settlement_id: string | null;
  status: 'held' | 'outstanding' | 'pending' | 'paid';
  paid_at: string | null;
}

export interface RiderLedgerPage {
  total: number;
  entries: RiderLedgerEntry[];
}

export interface RiderPaymentEntry {
  id: string;
  settlement_id: string;
  amount: number;
  confirmed_at: string;
  confirmed_by: string | null;
  notes: string | null;
  origin: 'live' | 'legacy_cutover';
  earnings_total: number;
  penalties_total: number;
  debt_in: number;
  debt_recovered: number;
  debt_out: number;
  periods: SettlementPeriodCoverage[];
}

export interface RiderPaymentHistory {
  total: number;
  payments: RiderPaymentEntry[];
}

export interface OwnerSettlementRow {
  rider_id: string;
  rider_name: string;
  rider_phone: string;
  is_online: boolean | null;
  period_deliveries: number;
  period_base_pay: number | null;
  period_return_pay: number | null;
  period_peak_pay: number | null;
  period_delivered_earnings: number;
  period_cancelled_earnings: number;
  period_return_leg_earnings: number;
  period_earnings: number;
  has_period_activity: boolean;
  outstanding_earnings: number;
  held_earnings: number;
  unapplied_penalties: number;
  debt_outstanding: number;
  debt_reserved?: number;
  debt_adjustable?: number;
  cash_payable: number;
  can_reserve: boolean;
  pending_settlement_id: string | null;
  pending_cash: number | null;
  pending_earnings: number | null;
  pending_penalties: number | null;
  pending_debt_in: number | null;
  pending_debt_out: number | null;
  pending_created_at: string | null;
  pending_notes: string | null;
  pending?: SettlementRequestSnapshot | null;
  last_payment_amount: number | null;
  last_payment_at: string | null;
  period_confirmed_cash: number;
}

import { isValidUUID } from '@/lib/validation';

export type DebtMovementType =
  | 'settlement_earnings_deduction'
  | 'repayment'
  | 'waiver'
  | 'correction';

export type DebtAdjustmentType = 'repayment' | 'waiver' | 'correction';

export type DebtReferenceKind = 'entry' | 'penalty' | 'settlement';

export interface RiderDebtMovement {
  id: string;
  rider_id: string;
  movement_type: DebtMovementType;
  type?: DebtMovementType;
  amount: number;
  signed_amount: number;
  debt_delta: number;
  reason: string | null;
  reference: string | null;
  reference_kind: DebtReferenceKind | null;
  reference_id: string | null;
  settlement_id: string | null;
  original_entry_id: string | null;
  recorded_by_role: string;
  recorded_at: string;
  created_at?: string;
  client_request_id: string | null;
  balance_after: number;
  running_balance: number;
}

export interface DebtReferenceOption {
  kind: DebtReferenceKind;
  id: string;
  label: string;
  amount: number;
  at: string | null;
  movement_type?: DebtMovementType | null;
}

export interface RiderDebtHistory {
  rider_id: string;
  balance: number;
  debt_outstanding: number;
  debt_reserved: number;
  debt_adjustable: number;
  total: number;
  movements: RiderDebtMovement[];
  references: DebtReferenceOption[];
}

export interface DebtAdjustmentEntrySnapshot {
  id: string;
  rider_id: string;
  movement_type: DebtMovementType;
  type?: DebtMovementType;
  amount: number;
  signed_amount: number;
  reason: string | null;
  reference: string | null;
  reference_kind: DebtReferenceKind | null;
  reference_id: string | null;
  settlement_id: string | null;
  original_entry_id: string | null;
  recorded_by_role: string;
  recorded_at: string;
  client_request_id: string | null;
  balance_after: number;
  duplicate: boolean;
  debt_outstanding: number;
  debt_reserved: number;
  debt_adjustable: number;
}

export const DEBT_MOVEMENT_LABELS: Record<DebtMovementType, string> = {
  settlement_earnings_deduction: 'Settlement earnings deduction',
  repayment: 'Repayment',
  waiver: 'Waiver',
  correction: 'Correction',
};

export const PENDING_SETTLEMENT_ADJUSTMENT_ERROR =
  'Amount exceeds adjustable debt. Confirm or cancel the pending settlement first.';

export const OUTSTANDING_DEBT_EXCEEDED_ERROR = 'Amount exceeds outstanding debt';

const MAX_PAISE = 9_999_999_999; // riders.outstanding_penalty_debt NUMERIC(10,2) ceiling

export function toPaise(amount: number): number {
  return Math.round(amount * 100);
}

export function fromPaise(paise: number): number {
  return Math.round(paise) / 100;
}

export type AmountResult = { ok: true; amount: number } | { ok: false; error: string };

export function normalizeDebtAmount(
  raw: unknown,
  options: { allowNegative: boolean; allowZero: boolean },
): AmountResult {
  const value =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && raw.trim() !== ''
        ? Number(raw)
        : Number.NaN;
  if (!Number.isFinite(value)) {
    return { ok: false, error: 'Invalid amount' };
  }
  const scaled = value * 100;
  if (Math.abs(scaled - Math.round(scaled)) > 1e-6) {
    return { ok: false, error: 'Amount can have at most two decimal places' };
  }
  const paise = Math.round(scaled);
  if (Math.abs(paise) > MAX_PAISE) {
    return { ok: false, error: 'Amount is too large' };
  }
  const amount = fromPaise(paise);
  if (!options.allowZero && paise === 0) {
    return { ok: false, error: 'Amount must be greater than zero' };
  }
  if (!options.allowNegative && paise < 0) {
    return { ok: false, error: 'Amount must be greater than zero' };
  }
  return { ok: true, amount };
}

export function computeAdjustableDebt(outstanding: unknown, reserved: unknown): number {
  const debtPaise = Math.max(0, toPaise(Number(outstanding ?? 0) || 0));
  const reservedPaise = Math.max(0, toPaise(Number(reserved ?? 0) || 0));
  return fromPaise(Math.max(0, debtPaise - reservedPaise));
}

export function validateReductionAgainstBalance(
  amount: number,
  outstanding: number,
  reserved: number,
): string | null {
  const amountPaise = toPaise(amount);
  const debtPaise = Math.max(0, toPaise(outstanding));
  const adjustablePaise = Math.max(0, toPaise(computeAdjustableDebt(outstanding, reserved)));
  if (amountPaise > debtPaise) return OUTSTANDING_DEBT_EXCEEDED_ERROR;
  if (amountPaise > adjustablePaise) return PENDING_SETTLEMENT_ADJUSTMENT_ERROR;
  return null;
}

export function movementDebtDelta(type: DebtMovementType, amount: number): number {
  if (type === 'correction') return fromPaise(toPaise(amount));
  return -Math.abs(fromPaise(toPaise(amount)));
}

export type BalanceResult = { ok: true; balance: number } | { ok: false; error: string };

export function applyDebtMovement(
  currentBalance: number,
  type: DebtMovementType,
  amount: number,
): BalanceResult {
  const currentPaise = Math.max(0, toPaise(Number(currentBalance) || 0));
  const amountPaise = toPaise(amount);
  let nextPaise: number;
  if (type === 'correction') {
    if (amountPaise === 0) return { ok: false, error: 'Correction amount cannot be zero' };
    nextPaise = currentPaise + amountPaise;
  } else {
    if (amountPaise <= 0) return { ok: false, error: 'Amount must be greater than zero' };
    nextPaise = currentPaise - amountPaise;
  }
  if (nextPaise < 0) {
    return { ok: false, error: type === 'correction' ? 'Correction cannot reduce debt below zero' : OUTSTANDING_DEBT_EXCEEDED_ERROR };
  }
  return { ok: true, balance: fromPaise(nextPaise) };
}

function cleanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function validateRequestId(value: unknown): { ok: true; requestId: string } | { ok: false; error: string } {
  const requestId = cleanText(value);
  if (!requestId) return { ok: false, error: 'A client request id is required' };
  if (requestId.length > 200) return { ok: false, error: 'Client request id is too long' };
  return { ok: true, requestId };
}

interface BaseAdjustmentInput {
  riderId?: unknown;
  amount?: unknown;
  reason?: unknown;
  note?: unknown;
  reference?: unknown;
  referenceKind?: unknown;
  referenceId?: unknown;
  requestId?: unknown;
}

export interface ValidRepayment {
  riderId: string;
  amount: number;
  note: string | null;
  reference: string | null;
  requestId: string;
}

export function validateRepaymentInput(
  input: BaseAdjustmentInput,
): { ok: true; value: ValidRepayment } | { ok: false; error: string } {
  if (typeof input.riderId !== 'string' || !isValidUUID(input.riderId)) {
    return { ok: false, error: 'Invalid rider ID' };
  }
  const amount = normalizeDebtAmount(input.amount, { allowNegative: false, allowZero: false });
  if (!amount.ok) return amount;
  const request = validateRequestId(input.requestId);
  if (!request.ok) return request;
  return {
    ok: true,
    value: {
      riderId: input.riderId,
      amount: amount.amount,
      note: cleanText(input.note) ?? cleanText(input.reason),
      reference: cleanText(input.reference),
      requestId: request.requestId,
    },
  };
}

export interface ValidWaiver {
  riderId: string;
  amount: number;
  reason: string;
  reference: string | null;
  requestId: string;
}

export function validateWaiverInput(
  input: BaseAdjustmentInput,
): { ok: true; value: ValidWaiver } | { ok: false; error: string } {
  if (typeof input.riderId !== 'string' || !isValidUUID(input.riderId)) {
    return { ok: false, error: 'Invalid rider ID' };
  }
  const amount = normalizeDebtAmount(input.amount, { allowNegative: false, allowZero: false });
  if (!amount.ok) return amount;
  const reason = cleanText(input.reason);
  if (!reason) return { ok: false, error: 'A reason is required to waive debt' };
  const request = validateRequestId(input.requestId);
  if (!request.ok) return request;
  return {
    ok: true,
    value: {
      riderId: input.riderId,
      amount: amount.amount,
      reason,
      reference: cleanText(input.reference),
      requestId: request.requestId,
    },
  };
}

export interface ValidCorrection {
  riderId: string;
  amount: number;
  reason: string;
  referenceKind: DebtReferenceKind;
  referenceId: string;
  reference: string | null;
  requestId: string;
}

export function validateCorrectionInput(
  input: BaseAdjustmentInput,
): { ok: true; value: ValidCorrection } | { ok: false; error: string } {
  if (typeof input.riderId !== 'string' || !isValidUUID(input.riderId)) {
    return { ok: false, error: 'Invalid rider ID' };
  }
  const amount = normalizeDebtAmount(input.amount, { allowNegative: true, allowZero: false });
  if (!amount.ok) return amount;
  const reason = cleanText(input.reason);
  if (!reason) return { ok: false, error: 'A reason is required to correct debt' };
  const referenceKind = input.referenceKind;
  if (referenceKind !== 'entry' && referenceKind !== 'penalty' && referenceKind !== 'settlement') {
    return { ok: false, error: 'A correction requires a reference to an entry, penalty, or settlement' };
  }
  if (typeof input.referenceId !== 'string' || !isValidUUID(input.referenceId)) {
    return { ok: false, error: 'A correction requires a valid reference id' };
  }
  const request = validateRequestId(input.requestId);
  if (!request.ok) return request;
  return {
    ok: true,
    value: {
      riderId: input.riderId,
      amount: amount.amount,
      reason,
      referenceKind,
      referenceId: input.referenceId,
      reference: cleanText(input.reference),
      requestId: request.requestId,
    },
  };
}

export function normalizeDebtHistory(raw: unknown, riderId: string): RiderDebtHistory {
  const data = (raw ?? {}) as Partial<RiderDebtHistory>;
  const movements: RiderDebtMovement[] = Array.isArray(data.movements)
    ? data.movements.map((movement) => ({
        ...movement,
        amount: Number(movement.amount ?? 0),
        signed_amount: Number(
          movement.signed_amount ?? movementDebtDelta(movement.movement_type, Number(movement.amount ?? 0)),
        ),
        debt_delta: Number(
          movement.debt_delta ?? movementDebtDelta(movement.movement_type, Number(movement.amount ?? 0)),
        ),
        balance_after: Number(movement.balance_after ?? 0),
        running_balance: Number(movement.running_balance ?? movement.balance_after ?? 0),
      }))
    : [];
  const balance = Number(data.balance ?? data.debt_outstanding ?? 0);
  const reserved = Number(data.debt_reserved ?? 0);
  return {
    rider_id: data.rider_id ?? riderId,
    balance,
    debt_outstanding: Number(data.debt_outstanding ?? balance),
    debt_reserved: reserved,
    debt_adjustable: Number(data.debt_adjustable ?? computeAdjustableDebt(balance, reserved)),
    total: Number(data.total ?? movements.length),
    movements,
    references: Array.isArray(data.references) ? data.references : [],
  };
}

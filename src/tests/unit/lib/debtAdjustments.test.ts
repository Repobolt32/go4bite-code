import { describe, expect, it } from 'vitest';
import {
  applyDebtMovement,
  computeAdjustableDebt,
  movementDebtDelta,
  normalizeDebtAmount,
  validateCorrectionInput,
  validateReductionAgainstBalance,
  validateRepaymentInput,
  validateWaiverInput,
} from '@/lib/debtAdjustments';

const RIDER_ID = '11111111-1111-4111-8111-111111111111';
const ENTRY_ID = '22222222-2222-4222-8222-222222222222';
const REQUEST_ID = 'req-1';

describe('debt adjustment arithmetic', () => {
  it('normalizes two-decimal rupee amounts without floating drift', () => {
    expect(normalizeDebtAmount(100, { allowNegative: false, allowZero: false })).toEqual({ ok: true, amount: 100 });
    expect(normalizeDebtAmount('0.1', { allowNegative: false, allowZero: false })).toEqual({ ok: true, amount: 0.1 });
    expect(normalizeDebtAmount(0.1 + 0.2, { allowNegative: false, allowZero: false })).toEqual({ ok: true, amount: 0.3 });
    expect(normalizeDebtAmount('928.50', { allowNegative: false, allowZero: false })).toEqual({ ok: true, amount: 928.5 });
    expect(normalizeDebtAmount('-40', { allowNegative: true, allowZero: false })).toEqual({ ok: true, amount: -40 });
  });

  it('refuses zero, negative, non-finite, invalid and sub-paise amounts', () => {
    for (const value of [0, '0', -1, '-0.01', '', 'abc', null, undefined, Number.NaN, Infinity]) {
      const result = normalizeDebtAmount(value, { allowNegative: false, allowZero: false });
      expect(result.ok, `expected refusal for ${String(value)}`).toBe(false);
    }
    expect(normalizeDebtAmount(0, { allowNegative: true, allowZero: false }).ok).toBe(false);
    expect(normalizeDebtAmount(100.123, { allowNegative: false, allowZero: false }).ok).toBe(false);
    expect(normalizeDebtAmount(1e20, { allowNegative: false, allowZero: false }).ok).toBe(false);
    expect(normalizeDebtAmount('99999999.99', { allowNegative: false, allowZero: false }).ok).toBe(true);
    expect(normalizeDebtAmount('100000000', { allowNegative: false, allowZero: false }).ok).toBe(false);
  });

  it('computes adjustable debt as outstanding minus reserved, never negative', () => {
    expect(computeAdjustableDebt(928, 600)).toBe(328);
    expect(computeAdjustableDebt(928, 0)).toBe(928);
    expect(computeAdjustableDebt(100, 150)).toBe(0);
    expect(computeAdjustableDebt(0.3, 0.1)).toBe(0.2);
  });

  it('refuses reductions above outstanding debt or reserved debt', () => {
    expect(validateReductionAgainstBalance(329, 928, 600)).toMatch(/confirm or cancel the pending settlement first/i);
    expect(validateReductionAgainstBalance(328, 928, 600)).toBeNull();
    expect(validateReductionAgainstBalance(929, 928, 600)).toMatch(/exceeds outstanding debt/i);
    expect(validateReductionAgainstBalance(100, 50, 0)).toMatch(/exceeds outstanding debt/i);
    expect(validateReductionAgainstBalance(50, 50, 0)).toBeNull();
  });

  it('applies repayment, waiver, deduction and signed corrections to the balance', () => {
    expect(applyDebtMovement(328, 'repayment', 100)).toEqual({ ok: true, balance: 228 });
    expect(applyDebtMovement(228, 'waiver', 228)).toEqual({ ok: true, balance: 0 });
    expect(applyDebtMovement(928, 'settlement_earnings_deduction', 600)).toEqual({ ok: true, balance: 328 });
    expect(applyDebtMovement(328, 'correction', -40)).toEqual({ ok: true, balance: 288 });
    expect(applyDebtMovement(328, 'correction', 50)).toEqual({ ok: true, balance: 378 });
    expect(applyDebtMovement(20, 'correction', -40).ok).toBe(false);
    expect(applyDebtMovement(20, 'repayment', 21).ok).toBe(false);
  });

  it('derives signed debt delta per movement type', () => {
    expect(movementDebtDelta('repayment', 100)).toBe(-100);
    expect(movementDebtDelta('waiver', 100)).toBe(-100);
    expect(movementDebtDelta('settlement_earnings_deduction', 600)).toBe(-600);
    expect(movementDebtDelta('correction', -40)).toBe(-40);
    expect(movementDebtDelta('correction', 50)).toBe(50);
  });
});

describe('debt adjustment validation', () => {
  it('validates repayments with optional note', () => {
    expect(validateRepaymentInput({ riderId: RIDER_ID, amount: 100, requestId: REQUEST_ID })).toEqual({
      ok: true,
      value: { riderId: RIDER_ID, amount: 100, note: null, reference: null, requestId: REQUEST_ID },
    });
    expect(validateRepaymentInput({ riderId: RIDER_ID, amount: 100, note: '  cash  ', requestId: REQUEST_ID })).toMatchObject({
      ok: true,
      value: { note: 'cash' },
    });
    expect(validateRepaymentInput({ riderId: RIDER_ID, amount: 0, requestId: REQUEST_ID }).ok).toBe(false);
    expect(validateRepaymentInput({ riderId: RIDER_ID, amount: 100, requestId: '' }).ok).toBe(false);
    expect(validateRepaymentInput({ riderId: 'bad', amount: 100, requestId: REQUEST_ID }).ok).toBe(false);
  });

  it('requires a reason for waivers', () => {
    expect(validateWaiverInput({ riderId: RIDER_ID, amount: 228, reason: '   ', requestId: REQUEST_ID }).ok).toBe(false);
    expect(validateWaiverInput({ riderId: RIDER_ID, amount: 228, reason: 'Goodwill', requestId: REQUEST_ID })).toEqual({
      ok: true,
      value: { riderId: RIDER_ID, amount: 228, reason: 'Goodwill', reference: null, requestId: REQUEST_ID },
    });
  });

  it('requires signed non-zero amounts, reason and reference for corrections', () => {
    expect(
      validateCorrectionInput({
        riderId: RIDER_ID,
        amount: -40,
        reason: 'Receipt was ₹60 not ₹100',
        referenceKind: 'entry',
        referenceId: ENTRY_ID,
        requestId: REQUEST_ID,
      }),
    ).toEqual({
      ok: true,
      value: {
        riderId: RIDER_ID,
        amount: -40,
        reason: 'Receipt was ₹60 not ₹100',
        referenceKind: 'entry',
        referenceId: ENTRY_ID,
        reference: null,
        requestId: REQUEST_ID,
      },
    });
    expect(
      validateCorrectionInput({ riderId: RIDER_ID, amount: 0, reason: 'x', referenceKind: 'entry', referenceId: ENTRY_ID, requestId: REQUEST_ID }).ok,
    ).toBe(false);
    expect(
      validateCorrectionInput({ riderId: RIDER_ID, amount: -40, reason: '', referenceKind: 'entry', referenceId: ENTRY_ID, requestId: REQUEST_ID }).ok,
    ).toBe(false);
    expect(
      validateCorrectionInput({ riderId: RIDER_ID, amount: -40, reason: 'x', referenceKind: 'entry', referenceId: 'bad', requestId: REQUEST_ID }).ok,
    ).toBe(false);
    expect(
      validateCorrectionInput({ riderId: RIDER_ID, amount: -40, reason: 'x', referenceKind: 'bad', referenceId: ENTRY_ID, requestId: REQUEST_ID }).ok,
    ).toBe(false);
  });
});

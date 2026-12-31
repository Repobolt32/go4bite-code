'use server';

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { verifyAdminSession } from '@/lib/auth';
import { logger } from '@/lib/logger';
import { isValidUUID } from '@/lib/validation';
import {
  normalizeDebtHistory,
  validateCorrectionInput,
  validateRepaymentInput,
  validateWaiverInput,
  type DebtAdjustmentEntrySnapshot,
  type RiderDebtHistory,
} from '@/lib/debtAdjustments';

function rpcErrorMessage(error: { message?: string } | null, fallback: string): string {
  return error?.message || fallback;
}

export async function recordDebtRepayment(input: {
  riderId: string;
  amount: number | string;
  note?: string;
  reason?: string;
  reference?: string;
  requestId: string;
}) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  const validated = validateRepaymentInput(input);
  if (!validated.ok) return { success: false, error: validated.error };
  const value = validated.value;

  const { data, error } = await supabaseAdmin.rpc('record_rider_debt_adjustment', {
    p_rider_id: value.riderId,
    p_movement_type: 'repayment',
    p_amount: value.amount,
    p_reason: value.note,
    p_reference: value.reference,
    p_reference_kind: null,
    p_reference_id: null,
    p_client_request_id: value.requestId,
    p_recorded_by_role: 'owner',
  });
  if (error) {
    logger.error('[DebtAdjustmentActions] record repayment failed', error);
    return { success: false, error: rpcErrorMessage(error, 'Failed to record repayment') };
  }
  return { success: true, data: data as unknown as DebtAdjustmentEntrySnapshot };
}

export async function recordDebtWaiver(input: {
  riderId: string;
  amount: number | string;
  reason: string;
  reference?: string;
  requestId: string;
}) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  const validated = validateWaiverInput(input);
  if (!validated.ok) return { success: false, error: validated.error };
  const value = validated.value;

  const { data, error } = await supabaseAdmin.rpc('record_rider_debt_adjustment', {
    p_rider_id: value.riderId,
    p_movement_type: 'waiver',
    p_amount: value.amount,
    p_reason: value.reason,
    p_reference: value.reference,
    p_reference_kind: null,
    p_reference_id: null,
    p_client_request_id: value.requestId,
    p_recorded_by_role: 'owner',
  });
  if (error) {
    logger.error('[DebtAdjustmentActions] record waiver failed', error);
    return { success: false, error: rpcErrorMessage(error, 'Failed to record waiver') };
  }
  return { success: true, data: data as unknown as DebtAdjustmentEntrySnapshot };
}

export async function recordDebtCorrection(input: {
  riderId: string;
  amount: number | string;
  reason: string;
  referenceKind: 'entry' | 'penalty' | 'settlement';
  referenceId: string;
  reference?: string;
  requestId: string;
}) {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };

  const validated = validateCorrectionInput(input);
  if (!validated.ok) return { success: false, error: validated.error };
  const value = validated.value;

  const { data, error } = await supabaseAdmin.rpc('record_rider_debt_adjustment', {
    p_rider_id: value.riderId,
    p_movement_type: 'correction',
    p_amount: value.amount,
    p_reason: value.reason,
    p_reference: value.reference,
    p_reference_kind: value.referenceKind,
    p_reference_id: value.referenceId,
    p_client_request_id: value.requestId,
    p_recorded_by_role: 'owner',
  });
  if (error) {
    logger.error('[DebtAdjustmentActions] record correction failed', error);
    return { success: false, error: rpcErrorMessage(error, 'Failed to record correction') };
  }
  return { success: true, data: data as unknown as DebtAdjustmentEntrySnapshot };
}

export async function getRiderDebtHistory(input: {
  riderId: string;
  limit?: number;
  offset?: number;
}): Promise<{ success: boolean; data?: RiderDebtHistory; error?: string }> {
  const auth = await verifyAdminSession();
  if (!auth.success) return { success: false, error: auth.error };
  if (!input?.riderId || !isValidUUID(input.riderId)) {
    return { success: false, error: 'Invalid rider ID' };
  }

  const { data, error } = await supabaseAdmin.rpc('get_rider_debt_history', {
    p_rider_id: input.riderId,
    p_limit: input.limit ?? 50,
    p_offset: input.offset ?? 0,
  });
  if (error) {
    logger.error('[DebtAdjustmentActions] get_rider_debt_history failed', error);
    return { success: false, error: rpcErrorMessage(error, 'Failed to load debt history') };
  }
  return { success: true, data: normalizeDebtHistory(data, input.riderId) };
}

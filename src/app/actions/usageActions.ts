'use server';

import { verifyAdminSession } from '@/lib/auth';
import { computeMonthlyUsage, type MonthlyUsageData, type MonthlyUsageResult } from '@/lib/monthlyUsage';
import { logger } from '@/lib/logger';

export type { MonthlyUsageData, MonthlyUsageResult };

/**
 * Advisory usage meter for the owner dashboard. NEVER gates order
 * placement — orderActions must never import this module (enforced by
 * src/tests/unit/actions/quota-no-gate.test.ts). Any failure returns
 * { success: false } so the UI renders nothing.
 */
export async function getMonthlyUsage(): Promise<MonthlyUsageResult> {
  try {
    const auth = await verifyAdminSession();
    if (!auth.success) return { success: false, error: auth.error ?? 'Unauthorized' };
    return await computeMonthlyUsage();
  } catch (err) {
    logger.error('[usage] getMonthlyUsage failed', err);
    return { success: false, error: 'Usage unavailable' };
  }
}

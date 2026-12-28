import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { logger } from '@/lib/logger';

/**
 * Shared server-side reader for order IDs with a pending food-return.
 * Used by both `GET /api/admin/pending-returns` and `getPendingReturnOrderIds`.
 */
export async function readPendingReturnOrderIds(): Promise<{
  success: boolean;
  data?: string[];
  error?: string;
}> {
  try {
    const { data, error } = await supabaseAdmin
      .from('order_returns')
      .select('order_id')
      .eq('status', 'pending');
    if (error) return { success: false, error: error.message };
    return { success: true, data: (data ?? []).map((r) => r.order_id) };
  } catch (err) {
    logger.error('[readPendingReturnOrderIds] failed:', err);
    return { success: false, error: 'Failed to load returns' };
  }
}

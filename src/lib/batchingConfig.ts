import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { logger } from '@/lib/logger';

export const DEFAULT_BATCHING_ENABLED = true;

/** Missing rows and null/non-boolean flags mean enabled (fail-safe default on). */
export function batchingEnabledFromRow(row: unknown): boolean {
  if (!row || typeof row !== 'object') return DEFAULT_BATCHING_ENABLED;
  const value = (row as { batching_enabled?: unknown }).batching_enabled;
  return typeof value === 'boolean' ? value : DEFAULT_BATCHING_ENABLED;
}

/**
 * Fresh, uncached read of the owner's Automatic batching switch. Offer polling
 * calls this on every refresh so a saved change applies on the next poll.
 */
export async function isAutomaticBatchingEnabled(): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin
      .from('app_settings')
      .select('batching_enabled')
      .eq('id', 'global')
      .maybeSingle();

    if (error) {
      logger.warn('[batchingConfig] read failed; treating batching as enabled', error);
      return DEFAULT_BATCHING_ENABLED;
    }

    return batchingEnabledFromRow(data);
  } catch (err) {
    logger.warn('[batchingConfig] unexpected read failure; treating batching as enabled', err);
    return DEFAULT_BATCHING_ENABLED;
  }
}

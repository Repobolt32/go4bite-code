import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { logger } from '@/lib/logger';
import { CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET } from '@/lib/customerUnavailable';

export interface RetentionSummary {
  listed: number;
  purged: number;
  skipped: number;
  failed: number;
}

interface ExpiredRow {
  case_id: string;
  order_id: string;
  evidence_object_path: string;
}

function isMissingObjectError(error: unknown): boolean {
  if (!error) return false;
  const e = error as { status?: number | string; statusCode?: number | string; message?: string };
  const status = String(e.status ?? e.statusCode ?? '');
  if (status === '404' || status === '400') {
    // Storage sometimes reports 400 for a malformed/absent key; only treat as
    // missing when the message confirms it. 404 always means missing.
    if (status === '404') return true;
  }
  const msg = (e.message ?? '').toLowerCase();
  return msg.includes('not found') || msg.includes('not_found') || msg.includes('does not exist');
}

/**
 * Ticket #240: delete evidence objects 7 days after resolution (or dispute
 * close), keeping case/financial rows. Eligibility and reference clearing are
 * DB-clock enforced. Idempotent and tolerant of already-missing objects.
 */
export async function purgeExpiredCustomerUnavailableEvidence(
  limit = 50,
): Promise<RetentionSummary> {
  const summary: RetentionSummary = { listed: 0, purged: 0, skipped: 0, failed: 0 };
  const { data: rowsRaw, error: listError } = await supabaseAdmin.rpc(
    'list_expired_customer_unavailable_evidence',
    { p_limit: limit },
  );
  if (listError) {
    logger.error('[customerUnavailableRetention] list RPC failed:', listError);
    throw new Error(listError.message || 'Could not list expired evidence');
  }
  const rows = (Array.isArray(rowsRaw) ? rowsRaw : []) as ExpiredRow[];
  summary.listed = rows.length;

  for (const row of rows) {
    const caseId = row.case_id;
    const path = row.evidence_object_path;
    if (!caseId || !path) {
      summary.skipped += 1;
      continue;
    }
    try {
      const { data: markData, error: markError } = await supabaseAdmin.rpc(
        'mark_customer_unavailable_evidence_purged',
        { p_case_id: caseId, p_expected_path: path },
      );
      if (markError) {
        logger.error(
          `[customerUnavailableRetention] mark-purged RPC failed for case ${caseId}:`,
          markError,
        );
        summary.failed += 1;
        continue;
      }
      const markRow = Array.isArray(markData)
        ? (markData[0] as { purged?: boolean } | undefined)
        : null;
      if (!markRow?.purged) {
        // Dispute opened or path changed between list and mark — leave rows.
        summary.skipped += 1;
        continue;
      }

      const { error: removeError } = await supabaseAdmin.storage
        .from(CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET)
        .remove([path]);
      if (removeError && !isMissingObjectError(removeError)) {
        logger.error(
          `[customerUnavailableRetention] storage remove failed for case ${caseId}:`,
          removeError,
        );
        const { error: restoreError } = await supabaseAdmin
          .from('customer_unavailable_cases')
          .update({
            evidence_object_path: path,
            evidence_purged_at: null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', caseId)
          .is('evidence_object_path', null)
          .not('evidence_purged_at', 'is', null);
        if (restoreError) {
          logger.error(
            `[customerUnavailableRetention] restore DB reference failed for case ${caseId}:`,
            restoreError,
          );
        }
        summary.failed += 1;
        continue;
      }
      summary.purged += 1;
    } catch (err) {
      logger.error(`[customerUnavailableRetention] purge threw for case ${caseId}:`, err);
      summary.failed += 1;
    }
  }
  return summary;
}

import { NextRequest, NextResponse } from 'next/server';
import { withTimeout } from '@/lib/withTimeout';
import { logger } from '@/lib/logger';
import { RIDER_DB_TIMEOUT_MS } from '@/lib/riderDashboardRead';
import { readRiderEarningsHistory, type RiderEarningsReadOptions } from '@/lib/riderEarningsRead';
import { authenticateRiderGetRequest, NO_STORE_HEADERS } from '@/lib/riderGetAuth';

export const dynamic = 'force-dynamic';

/**
 * Abortable HTTP endpoint for the rider earnings tab.
 *
 * Moves earnings reads off the Next.js Server Action queue so a slow or hung
 * earnings read can be aborted client-side and never blocks rider mutations.
 */
export async function GET(req: NextRequest) {
  const auth = await authenticateRiderGetRequest(
    req,
    'GET /api/rider/earnings',
    'Could not load earnings',
  );
  if (!auth.ok) return auth.response;

  try {
    const params = req.nextUrl.searchParams;
    const numericParam = (name: string): number | undefined => {
      const raw = params.get(name);
      if (raw == null || raw === '') return undefined;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : undefined;
    };
    const options: RiderEarningsReadOptions = {};
    const ledgerLimit = numericParam('ledger_limit');
    const ledgerOffset = numericParam('ledger_offset');
    const paymentLimit = numericParam('payment_limit');
    const paymentOffset = numericParam('payment_offset');
    if (ledgerLimit !== undefined) options.ledgerLimit = ledgerLimit;
    if (ledgerOffset !== undefined) options.ledgerOffset = ledgerOffset;
    if (paymentLimit !== undefined) options.paymentLimit = paymentLimit;
    if (paymentOffset !== undefined) options.paymentOffset = paymentOffset;
    const payload = await withTimeout(
      Object.keys(options).length > 0
        ? readRiderEarningsHistory(auth.riderId, options)
        : readRiderEarningsHistory(auth.riderId),
      RIDER_DB_TIMEOUT_MS,
      'rider earnings history',
    );
    if (!payload.success) {
      return NextResponse.json(
        { success: false, authExpired: false, error: 'Could not load earnings' },
        { status: 503, headers: NO_STORE_HEADERS },
      );
    }
    return NextResponse.json(payload, { status: 200, headers: NO_STORE_HEADERS });
  } catch (err) {
    logger.error('[GET /api/rider/earnings] earnings read failed or timed out:', err);
    return NextResponse.json(
      { success: false, authExpired: false, error: 'Could not load earnings' },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}

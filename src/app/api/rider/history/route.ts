import { NextRequest, NextResponse } from 'next/server';
import { verifyRiderToken } from '@/lib/auth';
import { isValidUUID } from '@/lib/validation';
import { withTimeout } from '@/lib/withTimeout';
import { logger } from '@/lib/logger';
import { RIDER_DB_TIMEOUT_MS } from '@/lib/riderDashboardRead';
import { readRider24HHistory } from '@/lib/riderHistoryRead';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

/**
 * Abortable HTTP endpoint for the rider 24h trip history tab.
 *
 * Moves history reads off the Next.js Server Action queue so a slow or hung
 * history read can be aborted client-side and never blocks rider mutations.
 */
export async function GET(req: NextRequest) {
  const authHeader = req.headers.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return NextResponse.json(
      { success: false, authExpired: true, error: 'Unauthorized' },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const riderIdParam = req.nextUrl.searchParams.get('riderId');
  if (riderIdParam !== null && !isValidUUID(riderIdParam)) {
    return NextResponse.json(
      { success: false, authExpired: true, error: 'Unauthorized' },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  let session: Awaited<ReturnType<typeof verifyRiderToken>>;
  try {
    session = await withTimeout(
      verifyRiderToken(token),
      RIDER_DB_TIMEOUT_MS,
      'rider token verify',
    );
  } catch (err) {
    logger.error('[GET /api/rider/history] token verification failed or timed out:', err);
    return NextResponse.json(
      { success: false, authExpired: false, error: 'History temporarily unavailable' },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  if (session.unavailable) {
    return NextResponse.json(
      { success: false, authExpired: false, error: 'History temporarily unavailable' },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  if (!session.success || !session.session || !isValidUUID(session.session.id)) {
    return NextResponse.json(
      { success: false, authExpired: true, error: 'Unauthorized' },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  if (riderIdParam !== null && session.session.id !== riderIdParam) {
    return NextResponse.json(
      { success: false, authExpired: true, error: 'Unauthorized' },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  try {
    const data = await withTimeout(
      readRider24HHistory(session.session.id),
      RIDER_DB_TIMEOUT_MS,
      'rider 24h history',
    );
    return NextResponse.json({ success: true, data }, { status: 200, headers: NO_STORE_HEADERS });
  } catch (err) {
    logger.error('[GET /api/rider/history] history read failed or timed out:', err);
    return NextResponse.json(
      { success: false, authExpired: false, error: 'History temporarily unavailable' },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }
}

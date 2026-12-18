import { NextRequest, NextResponse } from 'next/server';
import { verifyRiderToken } from '@/lib/auth';
import { isValidUUID } from '@/lib/validation';
import { withTimeout } from '@/lib/withTimeout';
import { logger } from '@/lib/logger';
import { RIDER_DB_TIMEOUT_MS, readRiderDashboardData } from '@/lib/riderDashboardRead';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

/**
 * Abortable HTTP endpoint for the rider dashboard 10s poll.
 *
 * Moves polling off the Next.js Server Action queue so a slow or hung
 * dashboard refresh can be aborted client-side and never blocks rider
 * mutations (`verifyRiderPickupCode`, `startRiding`, `markOrderAsDeliveredRider`).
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
    logger.error('[GET /api/rider/dashboard] token verification failed or timed out:', err);
    return NextResponse.json(
      { success: false, authExpired: false, error: 'Dashboard refresh temporarily unavailable' },
      { status: 503, headers: NO_STORE_HEADERS },
    );
  }

  if (session.unavailable) {
    return NextResponse.json(
      { success: false, authExpired: false, error: 'Dashboard refresh temporarily unavailable' },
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

  const payload = await readRiderDashboardData(session.session.id);
  return NextResponse.json(payload, { status: 200, headers: NO_STORE_HEADERS });
}

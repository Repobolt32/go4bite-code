import { NextRequest, NextResponse } from 'next/server';
import { verifyRiderToken } from '@/lib/auth';
import { isValidUUID } from '@/lib/validation';
import { withTimeout } from '@/lib/withTimeout';
import { logger } from '@/lib/logger';
import { RIDER_DB_TIMEOUT_MS } from '@/lib/riderDashboardRead';

export const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

export type RiderGetAuthResult =
  | { ok: true; riderId: string }
  | { ok: false; response: NextResponse };

/**
 * Shared Bearer-token + optional `riderId` auth gate for abortable rider GET routes.
 * Preserves a single `verifyRiderToken` lookup per request and fails closed with
 * `401 authExpired: true` on missing/invalid/mismatched auth or `503` on transient failure.
 */
export async function authenticateRiderGetRequest(
  req: NextRequest,
  routeLabel: string,
  unavailableError: string,
): Promise<RiderGetAuthResult> {
  const authHeader = req.headers.get('authorization') || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, authExpired: true, error: 'Unauthorized' },
        { status: 401, headers: NO_STORE_HEADERS },
      ),
    };
  }

  const riderIdParam = req.nextUrl.searchParams.get('riderId');
  if (riderIdParam !== null && !isValidUUID(riderIdParam)) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, authExpired: true, error: 'Unauthorized' },
        { status: 401, headers: NO_STORE_HEADERS },
      ),
    };
  }

  let session: Awaited<ReturnType<typeof verifyRiderToken>>;
  try {
    session = await withTimeout(
      verifyRiderToken(token),
      RIDER_DB_TIMEOUT_MS,
      'rider token verify',
    );
  } catch (err) {
    logger.error(`[${routeLabel}] token verification failed or timed out:`, err);
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, authExpired: false, error: unavailableError },
        { status: 503, headers: NO_STORE_HEADERS },
      ),
    };
  }

  if (session.unavailable) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, authExpired: false, error: unavailableError },
        { status: 503, headers: NO_STORE_HEADERS },
      ),
    };
  }

  if (!session.success || !session.session || !isValidUUID(session.session.id)) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, authExpired: true, error: 'Unauthorized' },
        { status: 401, headers: NO_STORE_HEADERS },
      ),
    };
  }

  if (riderIdParam !== null && session.session.id !== riderIdParam) {
    return {
      ok: false,
      response: NextResponse.json(
        { success: false, authExpired: true, error: 'Unauthorized' },
        { status: 401, headers: NO_STORE_HEADERS },
      ),
    };
  }

  return { ok: true, riderId: session.session.id };
}

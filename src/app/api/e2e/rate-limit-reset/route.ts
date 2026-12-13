import { timingSafeEqual } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { resetRateLimits } from '@/lib/rateLimit';
import { supabaseAdmin } from '@/lib/supabaseAdmin';

function secretMatches(expected: string, provided: string): boolean {
  if (expected.length === 0 || provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

/**
 * E2E-only seam: clears the shared rate-limit state between specs.
 *
 * Two stores must be cleared: the in-memory buckets, and the durable
 * `auth_throttle` table behind `consumeAuthAttempt`. The full suite performs
 * >50 admin logins, and the admin-global policy (50 / 15 min) counts successful
 * logins too, so without the durable clear later specs are rejected with
 * "Too many login attempts" even though the in-memory store is empty.
 *
 * Returns 404 unless the dedicated E2E gates and verification secret all match,
 * so the endpoint does not exist in production (mirrors src/proxy.ts).
 */
export async function POST(req: NextRequest) {
  const enabled =
    process.env.E2E_MODE === 'true' &&
    process.env.E2E_ALLOWED === 'true' &&
    process.env.NODE_ENV !== 'production';
  const expected = process.env.E2E_VERIFICATION_SECRET ?? '';
  const provided = req.headers.get('x-e2e-verification') ?? '';

  if (!enabled || !secretMatches(expected, provided)) {
    return new NextResponse(null, { status: 404 });
  }

  resetRateLimits();

  const { error } = await supabaseAdmin.from('auth_throttle').delete().neq('key', '');
  if (error) {
    return NextResponse.json({ ok: false, error: error.message }, { status: 500 });
  }

  return NextResponse.json({ ok: true });
}

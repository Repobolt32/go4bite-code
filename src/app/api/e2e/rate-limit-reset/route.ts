import { timingSafeEqual } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { revalidateTag } from 'next/cache';
import { resetRateLimits } from '@/lib/rateLimit';
import { supabaseAdmin } from '@/lib/supabaseAdmin';

function secretMatches(expected: string, provided: string): boolean {
  if (expected.length === 0 || provided.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
}

/**
 * E2E-only seam: clears the shared rate-limit state between specs.
 *
 * Three stores must be cleared: the in-memory buckets, the durable
 * `auth_throttle` table behind `consumeAuthAttempt`, and the settings caches.
 * The full suite performs >50 admin logins, and the admin-global policy
 * (50 / 15 min) counts successful logins too, so without the durable clear
 * later specs are rejected with "Too many login attempts" even though the
 * in-memory store is empty. Specs that seed `app_settings` (e.g. delivery
 * fees) need the tag purge because `unstable_cache` serves stale-while-
 * revalidate — without it a page keeps rendering the previously cached row
 * until a later render completes the background refresh.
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

  // expire: 0 => never serve stale; the next render blocks for a fresh read so
  // a seeded app_settings row is visible on the very next page load.
  revalidateTag('settings', { expire: 0 });
  revalidateTag('delivery-fee', { expire: 0 });

  return NextResponse.json({ ok: true });
}

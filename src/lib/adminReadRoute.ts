import { NextResponse } from 'next/server';
import { verifyAdminSession } from '@/lib/auth';
import { logger } from '@/lib/logger';

export async function requireAdminApiAuth(): Promise<NextResponse | null> {
  const auth = await verifyAdminSession();
  if (!auth.success) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }
  return null;
}

export async function handleAdminRead<T>(
  tag: string,
  failureMessage: string,
  reader: () => Promise<{ success: boolean; data?: T; error?: string }>,
): Promise<NextResponse> {
  const unauth = await requireAdminApiAuth();
  if (unauth) return unauth;

  try {
    const result = await reader();
    if (!result.success) {
      logger.error(`[${tag}] read failed:`, result.error);
      return NextResponse.json({ success: false, error: failureMessage }, { status: 500 });
    }
    return NextResponse.json(
      { success: true, data: result.data },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    logger.error(`[${tag}] unexpected error:`, err);
    return NextResponse.json({ success: false, error: failureMessage }, { status: 500 });
  }
}

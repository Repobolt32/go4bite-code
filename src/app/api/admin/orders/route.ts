import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminSession } from '@/lib/auth';
import { readOwnerOrders } from '@/lib/ownerOrdersRead';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const auth = await verifyAdminSession();
  if (!auth.success) {
    return NextResponse.json({ success: false, error: 'Unauthorized' }, { status: 401 });
  }

  const { searchParams } = req.nextUrl;
  const statusFilter = searchParams.get('status') || undefined;
  const query = searchParams.get('q') || undefined;
  const updatedSince = searchParams.get('since') || undefined;

  try {
    const result = await readOwnerOrders({ statusFilter, query, updatedSince });
    if (!result.success) {
      logger.error('[GET /api/admin/orders] read failed:', result.error);
      return NextResponse.json({ success: false, error: 'Failed to load orders' }, { status: 500 });
    }
    return NextResponse.json(
      { success: true, data: result.data ?? [] },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    logger.error('[GET /api/admin/orders] unexpected error:', err);
    return NextResponse.json({ success: false, error: 'Failed to load orders' }, { status: 500 });
  }
}

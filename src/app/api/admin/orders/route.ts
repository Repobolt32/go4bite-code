import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminSession } from '@/lib/auth';
import { readOwnerOrders } from '@/lib/ownerOrdersRead';
import { readCancelledOrders } from '@/lib/cancelledOrdersRead';
import { readCompletedOrders } from '@/lib/completedOrdersRead';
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
    if (searchParams.get('view') === 'cancelled') {
      const todayParam = searchParams.get('today');
      const result = await readCancelledOrders({
        query,
        page: searchParams.get('page') ?? undefined,
        order: searchParams.get('order') ?? undefined,
        orderId: searchParams.get('orderId') ?? undefined,
        today: todayParam === '1' || todayParam === 'true' ? true : undefined,
      });
      if (!result.success) {
        logger.error('[GET /api/admin/orders] cancelled read failed:', result.error);
        return NextResponse.json({ success: false, error: 'Failed to load orders' }, { status: 500 });
      }
      return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }

    if (searchParams.get('view') === 'completed') {
      const result = await readCompletedOrders({
        query,
        page: searchParams.get('page') ?? undefined,
      });
      if (!result.success) {
        logger.error('[GET /api/admin/orders] completed read failed:', result.error);
        return NextResponse.json({ success: false, error: 'Failed to load orders' }, { status: 500 });
      }
      return NextResponse.json(result, { headers: { 'Cache-Control': 'no-store' } });
    }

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

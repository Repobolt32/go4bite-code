import { NextRequest, NextResponse } from 'next/server';
import { verifyAdminSession } from '@/lib/auth';
import { readOwnerOrders } from '@/lib/ownerOrdersRead';
import { readCancelledOrders } from '@/lib/cancelledOrdersRead';
import { readCompletedOrders } from '@/lib/completedOrdersRead';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const NO_STORE_HEADERS = { 'Cache-Control': 'no-store' };

export async function GET(req: NextRequest) {
  const auth = await verifyAdminSession();
  if (!auth.success) {
    return NextResponse.json(
      { success: false, error: 'Unauthorized' },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  const { searchParams } = req.nextUrl;
  const view = searchParams.get('view');
  const statusFilter = searchParams.get('status') || undefined;
  const query = searchParams.get('q') || undefined;
  const updatedSince = searchParams.get('since') || undefined;

  try {
    if (view === 'cancelled') {
      const todayParam = searchParams.get('today');
      const result = await readCancelledOrders({
        // The Cancelled section search stays separate from All Orders ?q=.
        query: searchParams.get('cancelled_q') || undefined,
        page: searchParams.get('page') ?? undefined,
        order: searchParams.get('order') ?? undefined,
        orderId: searchParams.get('orderId') ?? undefined,
        today: todayParam === '1' || todayParam === 'true' ? true : undefined,
      });
      if (!result.success) {
        logger.error('[GET /api/admin/orders] cancelled read failed:', result.error);
        return NextResponse.json(
          { success: false, error: 'Failed to load orders' },
          { status: 500, headers: NO_STORE_HEADERS },
        );
      }
      return NextResponse.json(result, { headers: NO_STORE_HEADERS });
    }

    if (view === 'completed' || view === 'all') {
      const result = await readCompletedOrders({
        query,
        page: searchParams.get('page') ?? undefined,
        start: searchParams.get('start') ?? undefined,
        end: searchParams.get('end') ?? undefined,
      });
      if (!result.success) {
        logger.error('[GET /api/admin/orders] all-orders read failed:', result.error);
        return NextResponse.json(
          { success: false, error: 'Failed to load orders' },
          { status: 500, headers: NO_STORE_HEADERS },
        );
      }
      return NextResponse.json(result, { headers: NO_STORE_HEADERS });
    }

    const result = await readOwnerOrders({ statusFilter, query, updatedSince });
    if (!result.success) {
      logger.error('[GET /api/admin/orders] read failed:', result.error);
      return NextResponse.json(
        { success: false, error: 'Failed to load orders' },
        { status: 500, headers: NO_STORE_HEADERS },
      );
    }
    return NextResponse.json(
      { success: true, data: result.data ?? [] },
      { headers: NO_STORE_HEADERS },
    );
  } catch (err) {
    logger.error('[GET /api/admin/orders] unexpected error:', err);
    return NextResponse.json(
      { success: false, error: 'Failed to load orders' },
      { status: 500, headers: NO_STORE_HEADERS },
    );
  }
}

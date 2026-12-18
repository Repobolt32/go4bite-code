import { NextRequest, NextResponse } from 'next/server';
import { requireAdminApiAuth } from '@/lib/adminReadRoute';
import { readOrderPickupCode } from '@/lib/ownerOrderDetailsRead';
import { isValidUUID } from '@/lib/validation';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ orderId: string }> },
) {
  const unauth = await requireAdminApiAuth();
  if (unauth) return unauth;

  const { orderId } = await context.params;
  if (!isValidUUID(orderId)) {
    return NextResponse.json({ success: false, error: 'Invalid order ID' }, { status: 400 });
  }

  try {
    const result = await readOrderPickupCode(orderId);
    if (!result.success) {
      if (result.error === 'Order not found') {
        return NextResponse.json({ success: false, error: 'Order not found' }, { status: 404 });
      }
      logger.error('[GET /api/admin/orders/[orderId]/pickup-code] read failed:', result.error);
      return NextResponse.json({ success: false, error: 'Failed to load pickup code' }, { status: 500 });
    }
    return NextResponse.json(
      { success: true, data: result.data ?? { code: null } },
      { headers: { 'Cache-Control': 'no-store' } },
    );
  } catch (err) {
    logger.error('[GET /api/admin/orders/[orderId]/pickup-code] unexpected error:', err);
    return NextResponse.json({ success: false, error: 'Failed to load pickup code' }, { status: 500 });
  }
}

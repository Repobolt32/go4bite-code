import { NextRequest } from 'next/server';
import { handleAdminRead } from '@/lib/adminReadRoute';
import { readOwnerDashboardSnapshot } from '@/lib/ownerDashboardRead';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl;
  const query = searchParams.get('q') || undefined;
  const updatedSince = searchParams.get('since') || undefined;
  const includeOrders = searchParams.get('includeOrders') !== '0';
  const includeRecommendations = searchParams.get('includeRecommendations') !== '0';
  const includeLostBatchAlerts = searchParams.get('includeAlerts') !== '0';
  const includePendingReturns = searchParams.get('includeReturns') !== '0';
  const includeUsage = searchParams.get('includeUsage') === '1';
  const includeCancelled = searchParams.get('includeCancelled') !== '0';

  return handleAdminRead(
    'GET /api/admin/dashboard-snapshot',
    'Failed to load dashboard snapshot',
    () =>
      readOwnerDashboardSnapshot({
        query,
        updatedSince,
        includeOrders,
        includeRecommendations,
        includeLostBatchAlerts,
        includePendingReturns,
        includeUsage,
        includeCancelled,
      }),
  );
}

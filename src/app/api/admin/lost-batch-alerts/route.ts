import { handleAdminRead } from '@/lib/adminReadRoute';
import { readLostBatchAlerts } from '@/lib/ownerAdvisoriesRead';

export const dynamic = 'force-dynamic';

export async function GET() {
  return handleAdminRead(
    'GET /api/admin/lost-batch-alerts',
    'Failed to load lost-batch alerts',
    async () => {
      const res = await readLostBatchAlerts();
      return { success: res.success, data: res.data ?? [], error: res.error };
    },
  );
}

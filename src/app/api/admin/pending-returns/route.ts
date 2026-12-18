import { handleAdminRead } from '@/lib/adminReadRoute';
import { readPendingReturnOrderIds } from '@/lib/ownerAdvisoriesRead';

export const dynamic = 'force-dynamic';

export async function GET() {
  return handleAdminRead(
    'GET /api/admin/pending-returns',
    'Failed to load pending returns',
    async () => {
      const res = await readPendingReturnOrderIds();
      return { success: res.success, data: res.data ?? [], error: res.error };
    },
  );
}

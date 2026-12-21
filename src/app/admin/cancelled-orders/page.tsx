import { redirect } from 'next/navigation';
import { requireAdminSession } from '@/lib/adminGuard';

export const dynamic = 'force-dynamic';

export default async function AdminCancelledOrdersPage() {
  await requireAdminSession();
  redirect('/admin/orders?view=cancelled');
}

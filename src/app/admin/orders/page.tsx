import { supabaseAdmin } from '@/lib/supabaseAdmin';
import OwnerDashboardClient from '@/components/owner/OwnerDashboardClient';
import { toOrderRecord } from '@/types/orders';
import { OWNER_ORDER_COLUMNS, type OwnerOrderRow } from '@/lib/ownerOrderColumns';
import { sanitizeOrderSearchQuery, buildOrderSearchOrClause } from '@/lib/orderSearch';
import { filterReleasedForOwner } from '@/lib/cancellation';
import {
  createEmptyCancelledOrdersPage,
  readCancelledOrders,
} from '@/lib/cancelledOrdersRead';
import {
  createEmptyCompletedOrdersPage,
  readCompletedOrders,
} from '@/lib/completedOrdersRead';
import { requireAdminSession } from '@/lib/adminGuard';
import { Suspense } from 'react';

export const dynamic = 'force-dynamic';

export default async function AdminOrdersPage({
  searchParams,
}: {
  searchParams: Promise<{
    q?: string;
    view?: string;
    order?: string;
    orderId?: string;
    page?: string;
  }>;
}) {
  await requireAdminSession();

  const params = await searchParams;
  // Sanitize up-front: a query of only delimiters (e.g. "((") falls back to
  // the unfiltered list instead of a match-all ilike.%% clause.
  const cleanQuery = sanitizeOrderSearchQuery(params.q);

  // Same clause the poll applies via getOrdersForOwner(): sanitized so
  // commas/parens in the input can't corrupt the PostgREST .or() filter.
  const ordersQuery = cleanQuery
    ? supabaseAdmin
        .from('orders')
        .select(OWNER_ORDER_COLUMNS)
        .or(buildOrderSearchOrClause(cleanQuery))
        .order('created_at', { ascending: false })
        .limit(50)
    : supabaseAdmin
        .from('orders')
        .select(OWNER_ORDER_COLUMNS)
        .order('created_at', { ascending: false })
        .limit(50);

  // Spec D1: canonical delivery toggle lives in app_settings.
  const appSettingsQuery = supabaseAdmin
    .from('app_settings')
    .select('delivery_enabled')
    .eq('id', 'global')
    .single();

  const ordersPromise = Promise.resolve(ordersQuery);
  // The settings query is already in flight; fall back to null if it rejects
  // so a transient settings failure never blocks the orders list or leaks unhandled.
  const appSettingsPromise = Promise.resolve(appSettingsQuery).catch(() => ({ data: null }));
  const cancelledPromise = readCancelledOrders({
    query: cleanQuery || undefined,
    page: params.page,
    order: params.order,
    orderId: params.orderId,
  }).catch(() => ({ success: false as const, error: 'Could not load cancelled orders' }));

  const isCompletedView = params.view === 'completed';
  const completedPromise = isCompletedView
    ? readCompletedOrders({
        query: cleanQuery || undefined,
        page: params.page,
      }).catch(() => ({ success: false as const, error: 'Could not load completed orders' }))
    : Promise.resolve(null);

  const [{ data: ordersData, error: ordersError }, { data: appSettings }, cancelledRes, completedRes] =
    await Promise.all([ordersPromise, appSettingsPromise, cancelledPromise, completedPromise]);
  if (cleanQuery && ordersError) console.error('Search error:', ordersError);

  let initialOrders = (ordersData ?? []) as unknown as OwnerOrderRow[];

  // Same release rule as the poll (getOrdersForOwner): a confirmed order stays
  // hidden until the customer's free-cancel window ends (issue #40).
  const releasedConfirmedIds = new Set(
    filterReleasedForOwner(initialOrders.filter((order) => order.order_status === 'confirmed')).map(
      (order) => order.id,
    ),
  );
  initialOrders = initialOrders.filter(
    (order) => order.order_status !== 'confirmed' || releasedConfirmedIds.has(order.id),
  );

  const onlineStatus = appSettings?.delivery_enabled ?? true;
  const initialCancelledData = cancelledRes.success
    ? cancelledRes.data
    : createEmptyCancelledOrdersPage(cleanQuery);
  const initialCompletedData = completedRes
    ? completedRes.success
      ? completedRes.data
      : createEmptyCompletedOrdersPage(cleanQuery)
    : undefined;

  return (
    <div className="space-y-8">
      {/* Suspense boundary: OwnerDashboardClient reads ?q= via useSearchParams */}
      <Suspense>
        <OwnerDashboardClient
          initialOrders={(initialOrders ?? []).map(toOrderRecord)}
          initialOnlineStatus={onlineStatus}
          initialCancelledData={initialCancelledData}
          initialCompletedData={initialCompletedData}
        />
      </Suspense>
    </div>
  );
}

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { OWNER_ORDER_COLUMNS, type OwnerOrderRow } from '@/lib/ownerOrderColumns';
import { sanitizeOrderSearchQuery, buildOrderSearchOrClause } from '@/lib/orderSearch';
import { isReleasedForOwner } from '@/lib/cancellation';

export interface ReadOwnerOrdersOptions {
  statusFilter?: string;
  query?: string;
  updatedSince?: string;
}

export interface ReadOwnerOrdersResult {
  success: boolean;
  data?: OwnerOrderRow[];
  error?: string;
}

/**
 * Shared server-side reader for the owner order list.
 * Used by both `GET /api/admin/orders` and the `getOrdersForOwner` server action.
 */
export async function readOwnerOrders(
  options: ReadOwnerOrdersOptions = {},
): Promise<ReadOwnerOrdersResult> {
  let queryBuilder = supabaseAdmin
    .from('orders')
    .select(OWNER_ORDER_COLUMNS)
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(50);

  if (options.statusFilter) {
    queryBuilder = queryBuilder.eq('order_status', options.statusFilter);
  }

  if (options.updatedSince && Number.isFinite(Date.parse(options.updatedSince))) {
    queryBuilder = queryBuilder.gte('updated_at', options.updatedSince);
  }

  // Owner-dashboard search (?q=): same filter the page applies to
  // initialOrders, so polls never clobber a filtered view.
  const cleanQuery = sanitizeOrderSearchQuery(options.query);
  if (cleanQuery) {
    queryBuilder = queryBuilder.or(buildOrderSearchOrClause(cleanQuery));
  }

  const { data, error } = await queryBuilder;
  if (error) return { success: false, error: error.message };

  // Confirmed orders stay hidden until the shared release predicate says the
  // customer's free-cancel window is over (issue #40).
  const typedData = (data ?? []) as unknown as OwnerOrderRow[];
  const rows = typedData.filter(
    (order) => order.order_status !== 'confirmed' || isReleasedForOwner(order),
  );
  return { success: true, data: rows };
}

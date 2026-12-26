import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { OWNER_ORDER_COLUMNS, type OwnerOrderRow } from '@/lib/ownerOrderColumns';
import { sanitizeOrderSearchQuery, buildOrderSearchOrClause } from '@/lib/orderSearch';
import { isReleasedForOwner } from '@/lib/cancellation';

export const ACTIVE_ORDER_STATUSES = [
  'confirmed',
  'preparing',
  'ready',
  'out_for_delivery',
] as const;

export type ActiveOrderStatus = (typeof ACTIVE_ORDER_STATUSES)[number];

function isActiveOrderStatus(value: string | undefined): value is ActiveOrderStatus {
  return (ACTIVE_ORDER_STATUSES as readonly string[]).includes(value ?? '');
}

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
 * Scoped to active statuses only; completed/cancelled orders are served by their
 * own readers.
 */
export async function readOwnerOrders(
  options: ReadOwnerOrdersOptions = {},
): Promise<ReadOwnerOrdersResult> {
  let queryBuilder = supabaseAdmin
    .from('orders')
    .select(OWNER_ORDER_COLUMNS)
    .in('order_status', [...ACTIVE_ORDER_STATUSES])
    .is('deleted_at', null)
    .order('created_at', { ascending: false })
    .limit(50);

  // Only an active status may narrow the list; non-active filters are ignored
  // rather than widening the query beyond active work.
  if (isActiveOrderStatus(options.statusFilter)) {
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

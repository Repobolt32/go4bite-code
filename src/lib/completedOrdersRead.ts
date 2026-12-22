import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { buildOrderSearchOrClause, sanitizeOrderSearchQuery } from '@/lib/orderSearch';
import { logger } from '@/lib/logger';
import { normalizeOrderItems, type OrderRecord } from '@/types/orders';
import type { Json } from '@/types/database.types';

const PAGE_SIZE = 50;
const MAX_PAGE = Math.floor(2_147_483_647 / PAGE_SIZE);

export const COMPLETED_ORDER_COLUMNS =
  'id, friendly_id, order_status, created_at, delivered_at, auto_completed_at, customer_name, customer_phone, delivery_address, items, total_amount, payment_method, payment_status, rider_id, rider_phone, manual_dispatch, delivery_override_at';

export type CompletedRiderInfo = {
  name: string | null;
  phone: string | null;
};

export type CompletedOrder = Pick<
  OrderRecord,
  | 'id'
  | 'friendly_id'
  | 'order_status'
  | 'created_at'
  | 'delivered_at'
  | 'auto_completed_at'
  | 'customer_name'
  | 'customer_phone'
  | 'delivery_address'
  | 'items'
  | 'total_amount'
  | 'payment_method'
  | 'payment_status'
  | 'rider_id'
  | 'rider_phone'
  | 'manual_dispatch'
  | 'delivery_override_at'
> & {
  riders: CompletedRiderInfo | null;
};

type CompletedOrderRow = Omit<CompletedOrder, 'items' | 'riders'> & {
  items: Json;
};

export interface CompletedOrdersPage {
  orders: CompletedOrder[];
  query: string;
  page: number;
  nextPage: number | null;
}

export type CompletedOrdersResult =
  | { success: true; data: CompletedOrdersPage }
  | { success: false; error: string };

export function createEmptyCompletedOrdersPage(query = ''): CompletedOrdersPage {
  return {
    orders: [],
    query,
    page: 1,
    nextPage: null,
  };
}

function normalizeCompletedOrder(
  row: CompletedOrderRow,
  riderMap: Map<string, CompletedRiderInfo>,
): CompletedOrder {
  const riderRecord = row.rider_id ? (riderMap.get(row.rider_id) ?? null) : null;
  return {
    id: row.id,
    friendly_id: row.friendly_id,
    order_status: row.order_status,
    created_at: row.created_at,
    delivered_at: row.delivered_at,
    auto_completed_at: row.auto_completed_at ?? null,
    customer_name: row.customer_name,
    customer_phone: row.customer_phone,
    delivery_address: row.delivery_address,
    items: normalizeOrderItems(row.items),
    total_amount: row.total_amount,
    payment_method: row.payment_method,
    payment_status: row.payment_status,
    rider_id: row.rider_id,
    rider_phone: row.rider_phone,
    manual_dispatch: row.manual_dispatch,
    delivery_override_at: row.delivery_override_at,
    riders: riderRecord,
  };
}

/** Shared status-scoped completed orders reader. Call only after verifying admin session. */
export async function readCompletedOrders({
  query,
  page,
}: {
  query?: string;
  page?: string | number;
} = {}): Promise<CompletedOrdersResult> {
  const requestedPage =
    typeof page === 'number'
      ? page
      : typeof page === 'string'
        ? Number(page)
        : 1;
  const currentPage =
    Number.isInteger(requestedPage) && requestedPage > 0 && requestedPage <= MAX_PAGE
      ? requestedPage
      : 1;
  const offset = (currentPage - 1) * PAGE_SIZE;
  const cleanQuery = sanitizeOrderSearchQuery(typeof query === 'string' ? query : undefined);

  const completedQuery = supabaseAdmin
    .from('orders')
    .select(COMPLETED_ORDER_COLUMNS)
    .eq('order_status', 'delivered')
    .is('deleted_at', null)
    .order('delivered_at', { ascending: false, nullsFirst: false })
    .order('created_at', { ascending: false, nullsFirst: false })
    .order('id', { ascending: false })
    .range(offset, offset + PAGE_SIZE);

  if (cleanQuery) {
    completedQuery.or(buildOrderSearchOrClause(cleanQuery));
  }

  const { data, error } = await completedQuery.overrideTypes<CompletedOrderRow[], { merge: false }>();
  if (error) {
    logger.error('[readCompletedOrders]', error.message);
    return { success: false, error: 'Could not load completed orders' };
  }

  const rows = (data ?? []).slice(0, PAGE_SIZE);
  const riderIds = Array.from(
    new Set(rows.map((row) => row.rider_id).filter((id): id is string => Boolean(id))),
  );

  const ridersResult =
    riderIds.length > 0
      ? await supabaseAdmin.from('riders').select('id, name, phone').in('id', riderIds)
      : { data: [], error: null };

  if (ridersResult.error) {
    logger.error('[readCompletedOrders]', ridersResult.error.message);
    return { success: false, error: 'Could not load completed orders' };
  }

  const riderMap = new Map<string, CompletedRiderInfo>(
    (ridersResult.data ?? []).map((rider) => [
      rider.id as string,
      { name: (rider.name as string | null) ?? null, phone: (rider.phone as string | null) ?? null },
    ]),
  );

  return {
    success: true,
    data: {
      orders: rows.map((row) => normalizeCompletedOrder(row, riderMap)),
      query: cleanQuery,
      page: currentPage,
      nextPage: (data ?? []).length > PAGE_SIZE ? currentPage + 1 : null,
    },
  };
}

import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { buildOrderSearchOrClause, sanitizeOrderSearchQuery } from '@/lib/orderSearch';
import { getTodayIstDate } from '@/lib/reportRange';
import { isValidUUID } from '@/lib/validation';
import { logger } from '@/lib/logger';
import { normalizeOrderItems, type OrderRecord } from '@/types/orders';
import type { Json, Tables } from '@/types/database.types';

const PAGE_SIZE = 50;
const MAX_PAGE = Math.floor(2_147_483_647 / PAGE_SIZE);

export const CANCELLED_ORDER_COLUMNS =
  'id, friendly_id, order_status, created_at, updated_at, customer_name, customer_phone, delivery_address, items, total_amount, delivery_fee, payment_method, payment_status, refund_status, refunded_amount, cancelled_by, cancel_reason, customer_help_message, cancellation_stage, cancellation_refund_amount, rider_id, rider_phone';

export type CancelledRiderInfo = {
  name: string | null;
  phone: string | null;
};

export type CancelledOrder = Pick<
  OrderRecord,
  | 'id'
  | 'friendly_id'
  | 'order_status'
  | 'created_at'
  | 'updated_at'
  | 'customer_name'
  | 'customer_phone'
  | 'delivery_address'
  | 'items'
  | 'total_amount'
  | 'delivery_fee'
  | 'payment_method'
  | 'payment_status'
  | 'refund_status'
  | 'refunded_amount'
  | 'cancelled_by'
  | 'cancel_reason'
  | 'customer_help_message'
  | 'cancellation_stage'
  | 'cancellation_refund_amount'
  | 'rider_id'
  | 'rider_phone'
> & {
  riders: CancelledRiderInfo | null;
};

type CancelledOrderRow = Omit<CancelledOrder, 'items' | 'riders'> & {
  items: Json;
};

export type CancelledReturn = Pick<
  Tables<'order_returns'>,
  | 'order_id'
  | 'status'
  | 'confirmed_by'
  | 'handed_back_at'
  | 'force_closed_at'
  | 'penalty_amount'
  | 'penalty_reason'
>;

export interface CancelledOrdersPage {
  orders: CancelledOrder[];
  linkedOrder: CancelledOrder | null;
  highlightedId: string | null;
  returns: Record<string, CancelledReturn>;
  query: string;
  page: number;
  nextPage: number | null;
}

export type CancelledOrdersResult =
  | { success: true; data: CancelledOrdersPage }
  | { success: false; error: string };

export function createEmptyCancelledOrdersPage(query = ''): CancelledOrdersPage {
  return {
    orders: [],
    linkedOrder: null,
    highlightedId: null,
    returns: {},
    query,
    page: 1,
    nextPage: null,
  };
}

function historyReadError(error: { message: string }): CancelledOrdersResult {
  logger.error('[readCancelledOrders]', error.message);
  return { success: false, error: 'Could not load cancelled orders' };
}

function normalizeCancelledOrder(
  row: CancelledOrderRow,
  riderMap: Map<string, CancelledRiderInfo>,
): CancelledOrder {
  const riderRecord = row.rider_id ? (riderMap.get(row.rider_id) ?? null) : null;
  return {
    ...row,
    items: normalizeOrderItems(row.items),
    riders: riderRecord,
  };
}

/** Shared status-scoped cancelled orders reader. Call only after verifying admin session. */
export async function readCancelledOrders({
  query,
  page,
  order,
  orderId,
  today,
}: {
  query?: string;
  page?: string | number;
  order?: string;
  orderId?: string;
  today?: boolean;
} = {}): Promise<CancelledOrdersResult> {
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
  const target = typeof order === 'string' ? order.trim() : '';
  const targetId =
    typeof orderId === 'string' && isValidUUID(orderId) ? orderId.toLowerCase() : undefined;

  const cancelledBase = () =>
    supabaseAdmin
      .from('orders')
      .select(CANCELLED_ORDER_COLUMNS)
      .eq('order_status', 'cancelled')
      .is('deleted_at', null);

  const history = cancelledBase()
    .order('created_at', { ascending: false, nullsFirst: false })
    .order('id', { ascending: false })
    .range(offset, offset + PAGE_SIZE);

  if (today) {
    const startOfTodayIstIso = new Date(`${getTodayIstDate()}T00:00:00+05:30`).toISOString();
    history.gte('created_at', startOfTodayIstIso);
  }

  if (cleanQuery) {
    history.or(buildOrderSearchOrClause(cleanQuery));
  }

  const { data, error } = await history.overrideTypes<CancelledOrderRow[], { merge: false }>();
  if (error) return historyReadError(error);

  const rows = (data ?? []).slice(0, PAGE_SIZE);
  const inPageById = targetId ? rows.find((row) => row.id.toLowerCase() === targetId) : null;
  const inPageByFriendly =
    !targetId && target && !today && !cleanQuery && currentPage === 1
      ? rows.find((row) => row.friendly_id === target)
      : null;

  let highlightedId = inPageById?.id ?? inPageByFriendly?.id ?? null;
  let linkedRow: CancelledOrderRow | null = null;

  if (!highlightedId && (targetId || (target && target.length <= 64))) {
    const lookup = cancelledBase();
    if (targetId) {
      lookup.eq('id', targetId);
    } else {
      lookup.eq('friendly_id', target);
    }

    // Friendly IDs repeat daily; open the newest match when bookmarking by friendly_id.
    const match = await lookup
      .order('created_at', { ascending: false, nullsFirst: false })
      .order('id', { ascending: false })
      .limit(1)
      .overrideTypes<CancelledOrderRow[], { merge: false }>();

    if (match.error) return historyReadError(match.error);
    const row = match.data?.[0];
    if (row) {
      highlightedId = row.id;
      if (!rows.some((item) => item.id === row.id)) {
        linkedRow = row;
      }
    }
  }

  const allRows = linkedRow ? [...rows, linkedRow] : rows;
  const ids = allRows.map((row) => row.id);
  const riderIds = Array.from(
    new Set(allRows.map((row) => row.rider_id).filter((id): id is string => Boolean(id))),
  );

  const returnsPromise =
    ids.length > 0
      ? supabaseAdmin
          .from('order_returns')
          .select(
            'order_id, status, confirmed_by, handed_back_at, force_closed_at, penalty_amount, penalty_reason',
          )
          .in('order_id', ids)
      : Promise.resolve({ data: [], error: null });

  const ridersPromise =
    riderIds.length > 0
      ? supabaseAdmin.from('riders').select('id, name, phone').in('id', riderIds)
      : Promise.resolve({ data: [], error: null });

  const [returnsResult, ridersResult] = await Promise.all([returnsPromise, ridersPromise]);
  if (returnsResult.error) return historyReadError(returnsResult.error);
  if (ridersResult.error) return historyReadError(ridersResult.error);

  const returns: Record<string, CancelledReturn> = Object.fromEntries(
    (returnsResult.data ?? []).map((row) => [row.order_id, row as CancelledReturn]),
  );
  const riderMap = new Map<string, CancelledRiderInfo>(
    (ridersResult.data ?? []).map((rider) => [
      rider.id as string,
      { name: (rider.name as string | null) ?? null, phone: (rider.phone as string | null) ?? null },
    ]),
  );

  return {
    success: true,
    data: {
      orders: rows.map((row) => normalizeCancelledOrder(row, riderMap)),
      linkedOrder: linkedRow ? normalizeCancelledOrder(linkedRow, riderMap) : null,
      highlightedId,
      returns,
      query: cleanQuery,
      page: currentPage,
      nextPage: (data ?? []).length > PAGE_SIZE ? currentPage + 1 : null,
    },
  };
}

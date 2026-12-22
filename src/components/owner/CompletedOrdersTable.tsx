'use client';

import { CheckCircle2, Phone } from 'lucide-react';
import type { CompletedOrder, CompletedOrdersPage } from '@/lib/completedOrdersRead';
import { formatFriendlyId } from '@/lib/formatFriendlyId';
import { getPaymentBadge } from '@/lib/orderBadges';
import { formatDateTime } from '@/lib/weekRange';

interface CompletedOrdersTableProps {
  data: CompletedOrdersPage | null;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  onLoadMore?: () => void;
  loadingMore?: boolean;
  loadMoreError?: string | null;
}

function formatItemsSummary(items: CompletedOrder['items']): string {
  if (!items || items.length === 0) return '—';
  return items.map((item) => `${item.quantity}x ${item.name}`).join(', ');
}

function formatRiderLabel(order: CompletedOrder): string {
  const riderName = order.riders?.name;
  const riderPhone = order.riders?.phone ?? order.rider_phone;
  if (riderName) {
    return riderPhone ? `${riderName} (${riderPhone})` : riderName;
  }
  if (riderPhone) return riderPhone;
  if (order.manual_dispatch) return 'Manual dispatch';
  return 'Unassigned';
}

export default function CompletedOrdersTable({
  data,
  loading = false,
  error = null,
  onRetry,
  onLoadMore,
  loadingMore = false,
  loadMoreError = null,
}: CompletedOrdersTableProps) {
  const orders = data?.orders ?? [];
  const count = orders.length;

  return (
    <section
      aria-labelledby="completed-orders-heading"
      data-testid="completed-orders-section"
      className="space-y-4 min-w-0"
    >
      <h2
        id="completed-orders-heading"
        className="text-sm font-semibold text-slate-400 uppercase tracking-[0.08em] flex items-center gap-3"
      >
        <CheckCircle2 size={16} className="text-emerald-500" /> Completed Orders ({count})
      </h2>

      {loading && orders.length === 0 ? (
        <div
          role="status"
          className="text-center py-16 bg-slate-50/50 rounded-[2rem] border border-dashed border-slate-200"
        >
          <p className="text-xs font-semibold uppercase tracking-wide text-slate-500">
            Loading completed orders...
          </p>
        </div>
      ) : error && orders.length === 0 ? (
        <div className="text-center py-14 bg-red-50/40 rounded-[2rem] border border-red-200 space-y-3">
          <p className="text-xs font-semibold text-red-600">{error}</p>
          {onRetry && (
            <button
              type="button"
              onClick={onRetry}
              className="px-4 py-2 rounded-full border border-red-200 bg-white text-xs font-semibold text-red-700 hover:bg-red-50 transition-colors"
            >
              Retry
            </button>
          )}
        </div>
      ) : orders.length === 0 ? (
        <div className="text-center py-16 bg-slate-50/50 rounded-[2rem] border border-dashed border-slate-200 space-y-1">
          <p className="text-slate-500 font-bold uppercase tracking-wide text-xs">
            No completed orders
          </p>
          {data?.query && (
            <p className="text-xs text-slate-400">
              No delivered orders match &ldquo;{data.query}&rdquo;
            </p>
          )}
        </div>
      ) : (
        <div className="glass-card rounded-2xl border border-slate-200/80 overflow-hidden w-full min-w-0">
          <div className="overflow-x-auto w-full">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-100 bg-slate-50/60">
                  <th className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400 whitespace-nowrap">
                    Order
                  </th>
                  <th className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400 whitespace-nowrap">
                    Customer
                  </th>
                  <th className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                    Items
                  </th>
                  <th className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400 whitespace-nowrap">
                    Total
                  </th>
                  <th className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400 whitespace-nowrap">
                    Rider / Dispatch
                  </th>
                  <th className="px-4 py-3 text-[10px] font-semibold uppercase tracking-wide text-slate-400 whitespace-nowrap">
                    Delivered
                  </th>
                </tr>
              </thead>
              <tbody>
                {orders.map((order, idx) => {
                  const paymentBadge = getPaymentBadge(
                    order.payment_method,
                    order.payment_status,
                  );
                  const deliveredAtLabel = formatDateTime(
                    order.delivered_at || order.created_at,
                  );
                  const isAutoCompleted = Boolean(order.auto_completed_at);
                  const riderLabel = formatRiderLabel(order);

                  return (
                    <tr
                      key={order.id}
                      data-testid="completed-order-row"
                      data-order-id={order.id}
                      data-friendly-id={order.friendly_id ?? ''}
                      className={`border-b border-slate-100 last:border-0 align-top ${
                        idx % 2 === 0 ? 'bg-white' : 'bg-slate-50/40'
                      }`}
                    >
                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <div className="flex flex-col items-start gap-1">
                          <span className="font-mono text-sm font-bold text-slate-900">
                            {formatFriendlyId(order.friendly_id, order.id)}
                          </span>
                          {isAutoCompleted && (
                            <span
                              data-testid="auto-completed-badge"
                              className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-semibold bg-sky-50 text-sky-700 border border-sky-200"
                            >
                              Auto-completed
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3.5">
                        <p className="text-sm font-semibold text-slate-800 whitespace-nowrap">
                          {order.customer_name}
                        </p>
                        {order.customer_phone && (
                          <a
                            href={`tel:${order.customer_phone}`}
                            className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline whitespace-nowrap mt-0.5"
                          >
                            <Phone size={11} />
                            <span>{order.customer_phone}</span>
                          </a>
                        )}
                      </td>

                      <td className="px-4 py-3.5 text-xs text-slate-600 max-w-xs">
                        <p className="line-clamp-2">{formatItemsSummary(order.items)}</p>
                      </td>

                      <td className="px-4 py-3.5 whitespace-nowrap">
                        <div className="flex flex-col items-start gap-1">
                          <span className="font-mono text-sm font-bold text-slate-900">
                            ₹{Number(order.total_amount ?? 0)}
                          </span>
                          <span
                            className={`px-2 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wide border ${paymentBadge.className}`}
                          >
                            {paymentBadge.label}
                          </span>
                        </div>
                      </td>

                      <td className="px-4 py-3.5 text-xs text-slate-600">
                        <div className="flex flex-col items-start gap-1">
                          <span className="font-medium text-slate-700 whitespace-nowrap">
                            {riderLabel}
                          </span>
                          {order.manual_dispatch && order.riders?.name && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-600">
                              Manual dispatch
                            </span>
                          )}
                          {order.delivery_override_at && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-700 border border-amber-200">
                              Owner override
                            </span>
                          )}
                        </div>
                      </td>

                      <td className="px-4 py-3.5 text-xs font-medium text-slate-600 whitespace-nowrap">
                        {deliveredAtLabel || '—'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {data && data.nextPage !== null && onLoadMore && (
        <div className="flex flex-col items-center gap-2 pt-2">
          <button
            type="button"
            onClick={onLoadMore}
            disabled={loadingMore}
            className="px-5 py-2.5 rounded-full border border-slate-200 bg-white text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50 transition-colors"
          >
            {loadingMore ? 'Loading...' : 'Load more'}
          </button>
          {loadMoreError && (
            <p className="text-xs font-medium text-red-600">{loadMoreError}</p>
          )}
        </div>
      )}
    </section>
  );
}

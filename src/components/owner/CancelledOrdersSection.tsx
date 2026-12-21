'use client';

import { useEffect, useRef } from 'react';
import { AlertTriangle, ChevronDown } from 'lucide-react';
import type { CancelledOrder, CancelledOrdersPage } from '@/lib/cancelledOrdersRead';
import { formatFriendlyId } from '@/lib/formatFriendlyId';
import { formatDateTime } from '@/lib/weekRange';

interface CancelledOrdersSectionProps {
  data: CancelledOrdersPage;
  onLoadMore?: () => void;
  loadingMore?: boolean;
  loadMoreError?: string | null;
}

const CANCELLED_BY_LABELS: Record<string, string> = {
  customer: 'Customer cancelled',
  customer_unreachable: 'Customer unreachable',
  owner: 'Restaurant cancelled',
  admin: 'Admin cancelled',
  auto: 'Auto-cancelled (timeout)',
};

function getCancelledSourceLabel(cancelledBy: string | null | undefined): string {
  if (!cancelledBy) return 'Cancelled';
  return CANCELLED_BY_LABELS[cancelledBy] ?? 'Cancelled';
}

function buildDisplayOrders(data: CancelledOrdersPage): CancelledOrder[] {
  if (!data.linkedOrder) return data.orders;
  if (data.orders.some((order) => order.id === data.linkedOrder?.id)) {
    return data.orders;
  }
  return [data.linkedOrder, ...data.orders];
}

export default function CancelledOrdersSection({
  data,
  onLoadMore,
  loadingMore = false,
  loadMoreError = null,
}: CancelledOrdersSectionProps) {
  const highlightedCardRef = useRef<HTMLDivElement | null>(null);
  const displayOrders = buildDisplayOrders(data);

  useEffect(() => {
    if (!data.highlightedId) return;
    highlightedCardRef.current?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
  }, [data.highlightedId]);

  return (
    <section aria-labelledby="cancelled-orders-heading" className="space-y-4">
      <h3
        id="cancelled-orders-heading"
        className="text-sm font-semibold text-slate-400 uppercase tracking-[0.08em] mb-6 flex items-center gap-3"
      >
        <AlertTriangle size={16} className="text-red-500" /> Cancelled ({displayOrders.length})
      </h3>

      {displayOrders.length === 0 ? (
        <div className="text-center py-12 bg-slate-50/50 rounded-[2rem] border border-dashed border-slate-200">
          <p className="text-slate-400 font-bold uppercase tracking-wide text-xs">
            No cancelled orders
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {displayOrders.map((order) => {
            const isHighlighted = data.highlightedId === order.id;
            const returnRow = data.returns[order.id];
            const riderName = order.riders?.name;
            const riderPhone = order.riders?.phone ?? order.rider_phone;
            const placedAt = formatDateTime(order.created_at);

            return (
              <div
                key={order.id}
                ref={isHighlighted ? highlightedCardRef : undefined}
                data-testid="cancelled-order-card"
                data-order-id={order.id}
                data-friendly-id={order.friendly_id ?? ''}
                data-highlighted={isHighlighted ? 'true' : 'false'}
                className={`scroll-m-28 rounded-2xl border p-5 shadow-sm transition-all space-y-3 ${
                  isHighlighted
                    ? 'border-[#E61D49] bg-rose-50/30 ring-2 ring-[#E61D49]'
                    : 'border-slate-200/80 bg-white'
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 min-w-0">
                    <span className="font-mono text-sm font-bold text-slate-900">
                      {formatFriendlyId(order.friendly_id, order.id)}
                    </span>
                    <span className="text-xs font-semibold text-slate-600 truncate">
                      {getCancelledSourceLabel(order.cancelled_by)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 font-mono text-sm font-bold text-slate-900">
                    <span>₹{Number(order.total_amount ?? 0)}</span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                  <span className="font-medium text-slate-700">{order.customer_name}</span>
                  {placedAt && <span>Placed {placedAt}</span>}
                </div>

                <details
                  open={isHighlighted}
                  className="group rounded-xl border border-slate-100 bg-slate-50/60 px-3.5 py-2.5 text-xs text-slate-600"
                >
                  <summary className="flex cursor-pointer items-center justify-between font-semibold text-slate-700 select-none list-none">
                    <span>Order details</span>
                    <ChevronDown
                      size={14}
                      className="text-slate-400 transition-transform group-open:rotate-180"
                    />
                  </summary>
                  <div className="mt-3 space-y-2 border-t border-slate-200/70 pt-2.5">
                    <div>
                      <span className="font-semibold text-slate-700">Customer: </span>
                      <span>
                        {order.customer_name} · {order.customer_phone}
                      </span>
                    </div>
                    <div>
                      <span className="font-semibold text-slate-700">Address: </span>
                      <span>{order.delivery_address}</span>
                    </div>
                    {order.items.length > 0 && (
                      <div>
                        <span className="font-semibold text-slate-700">Items:</span>
                        <ul className="mt-1 space-y-0.5 pl-3 list-disc">
                          {order.items.map((item) => (
                            <li key={item.id || `${item.name}-${item.quantity}`}>
                              {item.quantity}x {item.name}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {order.cancel_reason && (
                      <div>
                        <span className="font-semibold text-slate-700">Reason: </span>
                        <span className="text-red-600">{order.cancel_reason}</span>
                      </div>
                    )}
                    {order.customer_help_message && (
                      <div>
                        <span className="font-semibold text-slate-700">Customer note: </span>
                        <span>{order.customer_help_message}</span>
                      </div>
                    )}
                    <div>
                      <span className="font-semibold text-slate-700">Rider: </span>
                      <span>
                        {riderName
                          ? `${riderName}${riderPhone ? ` (${riderPhone})` : ''}`
                          : riderPhone || 'No rider'}
                      </span>
                    </div>
                    {returnRow && (
                      <div>
                        <span className="font-semibold text-slate-700">Food return: </span>
                        <span className="capitalize">{returnRow.status.replace('_', ' ')}</span>
                      </div>
                    )}
                  </div>
                </details>
              </div>
            );
          })}
        </div>
      )}

      {data.nextPage !== null && onLoadMore && (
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


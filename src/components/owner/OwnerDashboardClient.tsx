'use client';

import { useEffect, useState, useRef, useCallback } from 'react';
import { listsEqualById, keyedMapsEqual } from '@/lib/listEquality';
import { logger } from '@/lib/logger';
import { useSearchParams } from 'next/navigation';
import { acceptOrder, markFoodReady, dispatchOrder, markDeliveredByOwner, ownerConfirmDelivery, toggleOnlineStatus, combineAndDispatch, combineHeldPair, bookForRapido, unbookRapido } from '@/app/actions/ownerActions';
import { cancelOrderByOwner } from '@/app/actions/ownerOrderCancelActions';
import type { BatchRecommendationResult, LostBatchAlert } from '@/app/actions/ownerActions';
import type { MonthlyUsageData } from '@/lib/monthlyUsage';
import type { OwnerDashboardSnapshotData } from '@/lib/ownerDashboardRead';
import { AnimatePresence } from 'framer-motion';
import type { OrderRecord } from '@/types/orders';
import { toOrderRecord } from '@/types/orders';
import {
  createEmptyCancelledOrdersPage,
  type CancelledOrdersPage,
} from '@/lib/cancelledOrdersRead';
import type { CompletedOrdersPage } from '@/lib/completedOrdersRead';
import { sanitizeOrderSearchQuery } from '@/lib/orderSearch';
import { emitDeliveryStatus, subscribeDeliveryStatus } from '@/lib/deliveryStatus';
import { ChefHat, Truck } from 'lucide-react';
import { useToast } from '@/components/ui/ToastProvider';
import { printReceipt, canPrint, PRINT_SKIPPED } from '@/lib/printing/client';
import OrderCard from './OrderCard';
import OnlineToggle from './OnlineToggle';
import PlanUsageBanner from './PlanUsageBanner';
import CancelledOrdersSection from './CancelledOrdersSection';
import CompletedOrdersTable from './CompletedOrdersTable';

const ORDERS_POLL_INTERVAL_MS = 15_000;
const ORDERS_FETCH_TIMEOUT_MS = 10_000;
const ORDERS_MAX_BACKOFF_MS = 120_000;
const SEARCH_DEBOUNCE_MS = 300;

interface DashboardSnapshotFetchOptions {
  query?: string;
  includeOrders?: boolean;
  includeRecommendations?: boolean;
  includeLostBatchAlerts?: boolean;
  includePendingReturns?: boolean;
  includeUsage?: boolean;
  controller?: AbortController;
  timeoutMs?: number;
}

async function fetchAdminDashboardSnapshot(
  options: DashboardSnapshotFetchOptions = {},
): Promise<OwnerDashboardSnapshotData | null> {
  const params = new URLSearchParams();
  if (options.query) params.set('q', options.query);
  if (options.includeOrders === false) params.set('includeOrders', '0');
  if (options.includeRecommendations === false) params.set('includeRecommendations', '0');
  if (options.includeLostBatchAlerts === false) params.set('includeAlerts', '0');
  if (options.includePendingReturns === false) params.set('includeReturns', '0');
  if (options.includeUsage === true) params.set('includeUsage', '1');
  const qs = params.toString();
  const url = qs ? `/api/admin/dashboard-snapshot?${qs}` : '/api/admin/dashboard-snapshot';

  const controller = options.controller ?? new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    options.timeoutMs ?? ORDERS_FETCH_TIMEOUT_MS,
  );
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      success?: boolean;
      data?: OwnerDashboardSnapshotData;
    };
    if (!body?.success || !body.data) return null;
    return body.data;
  } finally {
    clearTimeout(timeoutId);
  }
}

function preservePendingOrders(
  currentOrders: OrderRecord[],
  freshOrders: OrderRecord[],
  pendingIds: Set<string>,
): OrderRecord[] {
  if (pendingIds.size === 0) return freshOrders;
  const freshFiltered = freshOrders.filter((o) => !pendingIds.has(o.id));
  const keep = currentOrders.filter((o) => pendingIds.has(o.id));
  const keepIds = new Set(keep.map((o) => o.id));
  return [...freshFiltered.filter((o) => !keepIds.has(o.id)), ...keep];
}

export default function OwnerDashboardClient({
  initialOrders,
  initialOnlineStatus,
  initialCancelledData,
}: {
  initialOrders: OrderRecord[];
  initialOnlineStatus: boolean;
  initialCancelledData?: CancelledOrdersPage;
}) {
  const { push } = useToast();
  const [orders, setOrders] = useState<OrderRecord[]>(initialOrders);
  const [updating, setUpdating] = useState<string | null>(null);
  const [online, setOnline] = useState(initialOnlineStatus);
  const [toggleLoading, setToggleLoading] = useState(false);
  const [recommendations, setRecommendations] = useState<Map<string, BatchRecommendationResult>>(new Map());
  // Post-hoc merge alerts live in a SEPARATE map (keyed orderAId → alert).
  // Never overloaded onto `recommendations`: combine and merge are different
  // actions with different banners, pay math, and server paths.
  const [lostBatchAlerts, setLostBatchAlerts] = useState<Map<string, LostBatchAlert>>(new Map());
  const [combinedNames, setCombinedNames] = useState<Map<string, string>>(new Map());
  const pendingOrderIdsRef = useRef<Set<string>>(new Set());
  // Card-level dispatch failures, rendered inline (no alert()).
  const [dispatchErrors, setDispatchErrors] = useState<Map<string, string>>(new Map());
  const [printReady, setPrintReady] = useState(false);
  const [usage, setUsage] = useState<MonthlyUsageData | null>(null);
  useEffect(() => { setPrintReady(canPrint()); }, []);

  // The admin layout header owns the other online toggle; mirror its changes
  // so both controls and the layout bell agree on the same setting.
  useEffect(() => subscribeDeliveryStatus(setOnline), []);

  // Active ?q= search, read through a ref so the 15s poll effect below keeps
  // its [] deps (no interval teardown per keystroke) yet always polls with
  // the latest query. useSearchParams() is null outside a Suspense boundary
  // (unit tests) — treat as no filter.
  const searchParams = useSearchParams();
  const searchQuery = searchParams?.get('q') || '';
  const urlView = searchParams?.get('view') || '';
  const linkedOrderParam = searchParams?.get('order') || '';
  const linkedOrderIdParam = searchParams?.get('orderId') || '';
  const [activeView, setActiveView] = useState<string>(urlView);
  useEffect(() => {
    setActiveView(urlView);
  }, [urlView]);
  const isAllView = activeView === 'all' || activeView === 'completed';

  // Cancelled section (unresolved-by-default read; its search is independent
  // from the active-board ?q= and from All Orders search).
  const initialCancelledQuery = sanitizeOrderSearchQuery(initialCancelledData?.query ?? '');
  const [cancelledData, setCancelledData] = useState<CancelledOrdersPage>(
    () => initialCancelledData ?? createEmptyCancelledOrdersPage(''),
  );
  const [cancelledSearchInput, setCancelledSearchInput] = useState(
    () => initialCancelledData?.query ?? '',
  );
  const [appliedCancelledQuery, setAppliedCancelledQuery] = useState(
    () => initialCancelledQuery,
  );
  const [cancelledFetchTick, setCancelledFetchTick] = useState(0);
  const cancelledFetchTickRef = useRef(0);
  useEffect(() => {
    cancelledFetchTickRef.current = cancelledFetchTick;
  }, [cancelledFetchTick]);
  const [cancelledSearching, setCancelledSearching] = useState(false);
  const [loadingMoreCancelled, setLoadingMoreCancelled] = useState(false);
  const [loadMoreCancelledError, setLoadMoreCancelledError] = useState<string | null>(null);
  const cancelledSectionRef = useRef<HTMLDivElement | null>(null);
  const cancelledFetchAbortRef = useRef<AbortController | null>(null);
  const cancelledLoadMoreAbortRef = useRef<AbortController | null>(null);
  const appliedCancelledRequestRef = useRef<string>(
    `${initialCancelledQuery}|${linkedOrderParam}|${linkedOrderIdParam}|0`,
  );
  const cancelledActiveRequestRef = useRef<string>(
    `${initialCancelledQuery}|${linkedOrderParam}|${linkedOrderIdParam}|0`,
  );

  useEffect(() => {
    if (!initialCancelledData) return;
    cancelledLoadMoreAbortRef.current?.abort();
    cancelledLoadMoreAbortRef.current = null;
    setLoadingMoreCancelled(false);
    setCancelledData(initialCancelledData);
    setLoadMoreCancelledError(null);
    const q = sanitizeOrderSearchQuery(initialCancelledData.query ?? '');
    setCancelledSearchInput(initialCancelledData.query ?? '');
    setAppliedCancelledQuery(q);
    const key = `${q}|${linkedOrderParam}|${linkedOrderIdParam}|${cancelledFetchTickRef.current}`;
    appliedCancelledRequestRef.current = key;
    cancelledActiveRequestRef.current = key;
  }, [initialCancelledData, linkedOrderParam, linkedOrderIdParam]);

  const cancelledInputMountedRef = useRef(false);
  useEffect(() => {
    if (!cancelledInputMountedRef.current) {
      cancelledInputMountedRef.current = true;
      return;
    }
    // Any keystroke cancels an in-flight cancelled request immediately.
    cancelledFetchAbortRef.current?.abort();
    cancelledLoadMoreAbortRef.current?.abort();
    cancelledLoadMoreAbortRef.current = null;
    cancelledActiveRequestRef.current = '';
    setLoadingMoreCancelled(false);
    setLoadMoreCancelledError(null);
    const trimmed = cancelledSearchInput.trim();
    if (!trimmed) {
      setAppliedCancelledQuery('');
      setCancelledFetchTick((n) => n + 1);
      return;
    }
    const timer = setTimeout(() => {
      setAppliedCancelledQuery(sanitizeOrderSearchQuery(cancelledSearchInput));
      setCancelledFetchTick((n) => n + 1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [cancelledSearchInput]);

  useEffect(() => {
    const requestId = `${appliedCancelledQuery}|${linkedOrderParam}|${linkedOrderIdParam}|${cancelledFetchTick}`;
    cancelledActiveRequestRef.current = requestId;
    if (requestId === appliedCancelledRequestRef.current) return;
    cancelledLoadMoreAbortRef.current?.abort();
    cancelledLoadMoreAbortRef.current = null;
    setLoadingMoreCancelled(false);
    setLoadMoreCancelledError(null);
    const controller = new AbortController();
    cancelledFetchAbortRef.current?.abort();
    cancelledFetchAbortRef.current = controller;
    const params = new URLSearchParams({ view: 'cancelled' });
    if (appliedCancelledQuery) params.set('cancelled_q', appliedCancelledQuery);
    if (linkedOrderParam) params.set('order', linkedOrderParam);
    if (linkedOrderIdParam) params.set('orderId', linkedOrderIdParam);

    setCancelledSearching(true);

    fetch(`/api/admin/orders?${params.toString()}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as { success?: boolean; data?: CancelledOrdersPage };
      })
      .then((body) => {
        if (controller.signal.aborted) return;
        if (body?.success && body.data) {
          setCancelledData(body.data);
          setLoadMoreCancelledError(null);
          appliedCancelledRequestRef.current = requestId;
        }
        setCancelledSearching(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setCancelledSearching(false);
      });

    return () => controller.abort();
  }, [appliedCancelledQuery, cancelledFetchTick, linkedOrderParam, linkedOrderIdParam]);

  useEffect(() => {
    if (isAllView || activeView !== 'cancelled' || cancelledData.highlightedId) return;
    cancelledSectionRef.current?.scrollIntoView?.({ block: 'start', behavior: 'smooth' });
  }, [isAllView, activeView, cancelledData.highlightedId]);

  // All Orders (lazy: fetched only when the tab is opened/changed, never SSR/polled).
  const [allData, setAllData] = useState<CompletedOrdersPage | null>(null);
  const [allSearchInput, setAllSearchInput] = useState(() => searchQuery);
  const [allAppliedQuery, setAllAppliedQuery] = useState(() =>
    sanitizeOrderSearchQuery(searchQuery),
  );
  const [allFetchTick, setAllFetchTick] = useState(0);
  const [allRange, setAllRange] = useState<{ start: string; end: string } | null>(null);
  const [allLoading, setAllLoading] = useState(false);
  const [allError, setAllError] = useState<string | null>(null);
  const [loadingMoreAll, setLoadingMoreAll] = useState(false);
  const [loadMoreAllError, setLoadMoreAllError] = useState<string | null>(null);
  const allFetchAbortRef = useRef<AbortController | null>(null);
  const allLoadMoreAbortRef = useRef<AbortController | null>(null);
  const allAppliedKeyRef = useRef<string | null>(null);
  const allActiveKeyRef = useRef<string | null>(null);

  const allInputMountedRef = useRef(false);
  useEffect(() => {
    if (!allInputMountedRef.current) {
      allInputMountedRef.current = true;
      return;
    }
    allFetchAbortRef.current?.abort();
    allLoadMoreAbortRef.current?.abort();
    allLoadMoreAbortRef.current = null;
    allActiveKeyRef.current = null;
    setLoadingMoreAll(false);
    setLoadMoreAllError(null);
    const trimmed = allSearchInput.trim();
    if (!trimmed) {
      setAllAppliedQuery('');
      setAllFetchTick((n) => n + 1);
      return;
    }
    const timer = setTimeout(() => {
      setAllAppliedQuery(sanitizeOrderSearchQuery(allSearchInput));
      setAllFetchTick((n) => n + 1);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [allSearchInput]);

  useEffect(() => {
    if (!isAllView) {
      allLoadMoreAbortRef.current?.abort();
      allLoadMoreAbortRef.current = null;
      allActiveKeyRef.current = null;
      setLoadingMoreAll(false);
      setLoadMoreAllError(null);
      return;
    }
    const rangeKey = allRange ? `${allRange.start}..${allRange.end}` : '';
    const requestKey = `${allAppliedQuery}|${rangeKey}|${allFetchTick}`;
    allActiveKeyRef.current = requestKey;
    if (allAppliedKeyRef.current === requestKey) return;
    allLoadMoreAbortRef.current?.abort();
    allLoadMoreAbortRef.current = null;
    setLoadingMoreAll(false);
    setLoadMoreAllError(null);
    const controller = new AbortController();
    allFetchAbortRef.current?.abort();
    allFetchAbortRef.current = controller;
    const params = new URLSearchParams({ view: 'all' });
    if (allAppliedQuery) params.set('q', allAppliedQuery);
    if (allRange) {
      params.set('start', allRange.start);
      params.set('end', allRange.end);
    }

    setAllLoading(true);
    setAllError(null);
    setLoadMoreAllError(null);
    setAllData(null);

    fetch(`/api/admin/orders?${params.toString()}`, {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then(async (res) => {
        if (!res.ok) return null;
        return (await res.json()) as { success?: boolean; data?: CompletedOrdersPage };
      })
      .then((body) => {
        if (controller.signal.aborted) return;
        if (!body?.success || !body.data) {
          setAllError('Failed to load all orders.');
          setAllLoading(false);
          return;
        }
        setAllData(body.data);
        setAllError(null);
        setLoadMoreAllError(null);
        allAppliedKeyRef.current = requestKey;
        setAllLoading(false);
      })
      .catch(() => {
        if (controller.signal.aborted) return;
        setAllError('Failed to load all orders.');
        setAllLoading(false);
      });

    return () => controller.abort();
  }, [isAllView, allAppliedQuery, allRange, allFetchTick]);
  const queryRef = useRef(searchQuery);
  const ordersRef = useRef<OrderRecord[]>(initialOrders);
  const refreshInFlightRef = useRef(false);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const refreshFailureStreakRef = useRef(0);
  const refreshBackoffUntilRef = useRef(0);
  const mutationEpochRef = useRef(0);
  const unmountedRef = useRef(false);

  const invalidateInflightOrdersPoll = useCallback(() => {
    mutationEpochRef.current += 1;
    refreshAbortRef.current?.abort();
  }, []);

  useEffect(() => {
    queryRef.current = searchQuery;
    refreshAbortRef.current?.abort();
  }, [searchQuery, initialOrders]);

  useEffect(() => {
    ordersRef.current = orders;
  }, [orders]);

  const lastCancelledFingerprintRef = useRef<string | null>(null);
  const usageLoadedRef = useRef(false);

  const applyAdvisorySections = useCallback(
    (
      snapshot: OwnerDashboardSnapshotData,
      sections: {
        recommendations?: boolean;
        lostBatchAlerts?: boolean;
        usage?: boolean;
      },
    ) => {
      const failed = snapshot.failed;
      if (sections.recommendations && !failed?.recommendations && Array.isArray(snapshot.recommendations)) {
        setRecommendations((prev) => {
          const next = new Map(snapshot.recommendations.map((r) => [r.orderBId, r]));
          return keyedMapsEqual(prev, next) ? prev : next;
        });
      }
      if (sections.lostBatchAlerts && !failed?.lostBatchAlerts && Array.isArray(snapshot.lostBatchAlerts)) {
        setLostBatchAlerts((prev) => {
          const next = new Map(snapshot.lostBatchAlerts.map((a) => [a.orderAId, a]));
          return keyedMapsEqual(prev, next) ? prev : next;
        });
      }
      if (sections.usage && !failed?.usage) {
        usageLoadedRef.current = true;
        setUsage(snapshot.usage ?? null);
      }
    },
    [],
  );

  const applyOrdersFromSnapshot = useCallback((snapshot: OwnerDashboardSnapshotData) => {
    if (snapshot.failed?.orders || !Array.isArray(snapshot.orders)) return;
    const freshOrders = snapshot.orders.map(toOrderRecord);
    const merged = preservePendingOrders(
      ordersRef.current,
      freshOrders,
      pendingOrderIdsRef.current,
    );

    ordersRef.current = merged;

    setOrders((prev) => (merged === prev || listsEqualById(prev, merged) ? prev : merged));

    // A dispatch error is stale once its order leaves ready.
    setDispatchErrors((prev) => {
      if (prev.size === 0) return prev;
      const readyIds = new Set(
        merged.filter((o) => o.order_status === 'ready').map((o) => o.id),
      );
      let changed = false;
      const next = new Map(prev);
      for (const id of next.keys()) {
        if (!readyIds.has(id)) {
          next.delete(id);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, []);

  const handleReturnResolved = useCallback(() => {
    // Handoff / penalty / force-close changed unresolved-cancelled state.
    setCancelledFetchTick((n) => n + 1);
  }, [setCancelledFetchTick]);

  const refreshDashboardSnapshot = useCallback(
    async (options: { includeOrders?: boolean; includeUsage?: boolean; ignoreBackoff?: boolean } = {}) => {
      const includeOrders = options.includeOrders !== false;
      const includeUsage = options.includeUsage === true || !usageLoadedRef.current;
      if (refreshInFlightRef.current) return;
      if (!options.ignoreBackoff && Date.now() < refreshBackoffUntilRef.current) return;

      refreshInFlightRef.current = true;
      const controller = new AbortController();
      refreshAbortRef.current = controller;
      const startEpoch = mutationEpochRef.current;
      const startQuery = queryRef.current;

      const recordFailure = () => {
        refreshFailureStreakRef.current += 1;
        const delayMs = Math.min(
          ORDERS_MAX_BACKOFF_MS,
          ORDERS_POLL_INTERVAL_MS * 2 ** refreshFailureStreakRef.current,
        );
        refreshBackoffUntilRef.current = Date.now() + delayMs;
      };

      try {
        const snapshot = await fetchAdminDashboardSnapshot({
          query: includeOrders ? startQuery || undefined : undefined,
          includeOrders,
          includeRecommendations: true,
          includeLostBatchAlerts: true,
          includePendingReturns: false,
          includeUsage,
          controller,
        });

        if (
          unmountedRef.current ||
          controller.signal.aborted ||
          mutationEpochRef.current !== startEpoch ||
          (includeOrders && queryRef.current !== startQuery)
        ) {
          return;
        }
        if (!snapshot) {
          recordFailure();
          return;
        }

        if (includeOrders && snapshot.failed?.orders) {
          recordFailure();
        } else {
          refreshFailureStreakRef.current = 0;
          refreshBackoffUntilRef.current = 0;
        }

        if (includeOrders) {
          applyOrdersFromSnapshot(snapshot);
        }
        applyAdvisorySections(snapshot, {
          recommendations: true,
          lostBatchAlerts: true,
          usage: includeUsage,
        });

        // Fingerprint polling: refetch the unresolved-cancelled read only when
        // the fingerprint changes. The active list above is always authoritative
        // (no incremental cursor), so delivered/cancelled rows drop out on the
        // next tick even when the cancelled fingerprint is unchanged.
        const fingerprint = snapshot.cancelledFingerprint;
        if (typeof fingerprint === 'string') {
          const previous = lastCancelledFingerprintRef.current;
          lastCancelledFingerprintRef.current = fingerprint;
          if (previous !== null && previous !== fingerprint) {
            setCancelledFetchTick((n) => n + 1);
          }
        }
      } catch (err) {
        if (
          unmountedRef.current ||
          refreshAbortRef.current !== controller ||
          (controller.signal.aborted &&
            (mutationEpochRef.current !== startEpoch || queryRef.current !== startQuery))
        ) {
          return;
        }
        recordFailure();
        logger.error('[OwnerDashboardClient] dashboard snapshot refresh failed:', err);
      } finally {
        if (refreshAbortRef.current === controller) {
          refreshAbortRef.current = null;
          refreshInFlightRef.current = false;
        }
      }
    },
    [applyAdvisorySections, applyOrdersFromSnapshot, setCancelledFetchTick],
  );

  useEffect(() => {
    setOrders(initialOrders);
  }, [initialOrders]);

  // Consolidated mount + 15s polling (Realtime on views never fires; see BUG-021).
  // Passes the active ?q= through so a filtered view survives the poll.
  useEffect(() => {
    unmountedRef.current = false;
    void refreshDashboardSnapshot({ includeOrders: false, includeUsage: true });
    const pollInterval = setInterval(() => {
      if (document.hidden) return; // F1: backgrounded tab must not spend Google Routes quota
      void refreshDashboardSnapshot({ includeOrders: true, includeUsage: false });
    }, ORDERS_POLL_INTERVAL_MS);

    return () => {
      unmountedRef.current = true;
      clearInterval(pollInterval);
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
      refreshInFlightRef.current = false;
      cancelledFetchAbortRef.current?.abort();
      allFetchAbortRef.current?.abort();
    };
  }, [refreshDashboardSnapshot]);

  // F1: when the tab becomes visible again, refresh immediately instead of
  // waiting up to 15s for the next tick.
  useEffect(() => {
    const onVisible = () => {
      if (document.hidden) return;
      setCancelledFetchTick((n) => n + 1);
      void refreshDashboardSnapshot({
        includeOrders: true,
        includeUsage: false,
        ignoreBackoff: true,
      });
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refreshDashboardSnapshot]);

  // Polling is the sole sync mechanism (Realtime on views never fires; see BUG-021).

  // Listen for dismiss events from bell popup window
  // Accepted order from bell is handled by AdminLayout now.

  const handleAccept = useCallback(async (orderId: string) => {
    pendingOrderIdsRef.current.add(orderId);
    invalidateInflightOrdersPoll();
    setUpdating(orderId);
    try {
      const result = await acceptOrder(orderId);
      if (result.success) {
        setOrders(prev => prev.filter(o => o.id !== orderId));
      } else {
        push('Failed to accept: ' + result.error, 'error');
      }
    } finally {
      invalidateInflightOrdersPoll();
      pendingOrderIdsRef.current.delete(orderId);
      setUpdating(null);
    }
  }, [push, invalidateInflightOrdersPoll]);

  const handleFoodReady = useCallback(async (orderId: string) => {
    pendingOrderIdsRef.current.add(orderId);
    invalidateInflightOrdersPoll();
    setUpdating(orderId);
    try {
      const result = await markFoodReady(orderId);
      if (!result.success) push('Failed: ' + result.error, 'error');
    } finally {
      invalidateInflightOrdersPoll();
      pendingOrderIdsRef.current.delete(orderId);
      setUpdating(null);
    }
  }, [push, invalidateInflightOrdersPoll]);

  const handleDispatch = useCallback(async (orderId: string) => {
    pendingOrderIdsRef.current.add(orderId);
    invalidateInflightOrdersPoll();
    setUpdating(orderId);
    setDispatchErrors((prev) => {
      if (!prev.has(orderId)) return prev;
      const next = new Map(prev);
      next.delete(orderId);
      return next;
    });
    try {
      const result = await dispatchOrder(orderId);
      if (!result.success) {
        setDispatchErrors((prev) => new Map(prev).set(orderId, `Dispatch failed: ${result.error}`));
      } else {
        setOrders((prev) => {
          const target = prev.find((o) => o.id === orderId);
          const batchId = target?.batch_id ?? null;
          return prev.map((o) => {
            const inSameBatch = batchId != null && o.batch_id === batchId;
            if (o.id !== orderId && !inSameBatch) return o;
            return {
              ...o,
              order_status: 'out_for_delivery',
              manual_dispatch: true,
              pickup_otp_verified_at: o.pickup_otp_verified_at ?? new Date().toISOString(),
              rider_started_at:
                o.rider_started_at ?? (o.rider_id ? new Date().toISOString() : null),
            } as OrderRecord;
          });
        });
        push(
          result.dispatchedVia === 'owner'
            ? 'Manual dispatch recorded - no rider assigned'
            : 'Manual dispatch recorded with the assigned rider',
          'success'
        );
      }
    } finally {
      invalidateInflightOrdersPoll();
      pendingOrderIdsRef.current.delete(orderId);
      setUpdating(null);
    }
  }, [push, invalidateInflightOrdersPoll]);

  const handleMarkDelivered = useCallback(async (orderId: string) => {
    pendingOrderIdsRef.current.add(orderId);
    invalidateInflightOrdersPoll();
    setUpdating(orderId);
    setDispatchErrors((prev) => {
      if (!prev.has(orderId)) return prev;
      const next = new Map(prev);
      next.delete(orderId);
      return next;
    });
    try {
      const result = await markDeliveredByOwner(orderId);
      if (!result.success) {
        setDispatchErrors((prev) => new Map(prev).set(orderId, `Delivered failed: ${result.error}`));
      } else {
        setOrders((prev) =>
          prev.map((o) =>
            o.id === orderId
              ? { ...o, order_status: 'delivered', delivered_at: new Date().toISOString() } as OrderRecord
              : o
          )
        );
      }
    } finally {
      invalidateInflightOrdersPoll();
      pendingOrderIdsRef.current.delete(orderId);
      setUpdating(null);
    }
  }, [invalidateInflightOrdersPoll]);

  const handleConfirmDeliveryOverride = useCallback(async (orderId: string) => {
    const reason = window.prompt('Delivery override — why is the rider path not possible?\n(e.g. "rider stuck at door, GPS stale")');
    if (reason === null) return;
    if (reason.trim().length < 3) {
      push('Give a short reason (3–500 characters) for the audit trail.', 'error');
      return;
    }
    pendingOrderIdsRef.current.add(orderId);
    invalidateInflightOrdersPoll();
    setUpdating(orderId);
    setDispatchErrors((prev) => {
      if (!prev.has(orderId)) return prev;
      const next = new Map(prev);
      next.delete(orderId);
      return next;
    });
    try {
      const result = await ownerConfirmDelivery(orderId, reason.trim());
      if (!result.success) {
        setDispatchErrors((prev) => new Map(prev).set(orderId, `Override failed: ${result.error}`));
      } else {
        const nowIso = new Date().toISOString();
        setOrders((prev) =>
          prev.map((o) =>
            o.id === orderId
              ? ({
                  ...o,
                  order_status: 'delivered',
                  rider_earning: o.rider_earning && o.rider_earning > 0 ? o.rider_earning : null,
                  delivery_override_at: nowIso,
                  delivery_override_reason: reason.trim(),
                  delivery_override_by: 'owner',
                } as OrderRecord)
              : o
          )
        );
      }
    } finally {
      invalidateInflightOrdersPoll();
      pendingOrderIdsRef.current.delete(orderId);
      setUpdating(null);
    }
  }, [push, invalidateInflightOrdersPoll]);

  const handleCombine = useCallback(async (orderAId: string, orderBId: string) => {
    pendingOrderIdsRef.current.add(orderBId);
    pendingOrderIdsRef.current.add(orderAId);
    invalidateInflightOrdersPoll();
    setUpdating(orderBId);
    try {
      const result = await combineAndDispatch(orderAId, orderBId);
      if (result.success && result.data) {
        if (result.data.riderName) {
          setCombinedNames((prev) => new Map(prev).set(orderBId, result.data.riderName));
        }
        pendingOrderIdsRef.current.delete(orderBId);
        pendingOrderIdsRef.current.delete(orderAId);
        try {
          const snapshot = await fetchAdminDashboardSnapshot({
            query: queryRef.current || undefined,
            includeOrders: true,
            includeRecommendations: true,
            includeLostBatchAlerts: false,
            includePendingReturns: false,
            includeUsage: false,
          });
          if (snapshot) {
            applyOrdersFromSnapshot(snapshot);
            applyAdvisorySections(snapshot, { recommendations: true });
          }
        } catch (err) {
          logger.error('[OwnerDashboardClient] post-combine reload failed:', err);
        }
      } else {
        push('Failed to combine: ' + result.error, 'error');
      }
    } finally {
      invalidateInflightOrdersPoll();
      pendingOrderIdsRef.current.delete(orderBId);
      pendingOrderIdsRef.current.delete(orderAId);
      setUpdating(null);
    }
  }, [push, applyOrdersFromSnapshot, applyAdvisorySections, invalidateInflightOrdersPoll]);

  const handleMerge = useCallback(async (orderAId: string, orderBId: string) => {
    pendingOrderIdsRef.current.add(orderAId);
    pendingOrderIdsRef.current.add(orderBId);
    invalidateInflightOrdersPoll();
    setUpdating(orderAId);
    try {
      const result = await combineHeldPair(orderAId, orderBId);
      if (result.success && result.data) {
        if (result.data.riderName) {
          setCombinedNames((prev) => new Map(prev).set(orderBId, result.data.riderName));
        }
        pendingOrderIdsRef.current.delete(orderAId);
        pendingOrderIdsRef.current.delete(orderBId);
        try {
          const snapshot = await fetchAdminDashboardSnapshot({
            query: queryRef.current || undefined,
            includeOrders: true,
            includeRecommendations: true,
            includeLostBatchAlerts: true,
            includePendingReturns: false,
            includeUsage: false,
          });
          if (snapshot) {
            applyOrdersFromSnapshot(snapshot);
            applyAdvisorySections(snapshot, {
              recommendations: true,
              lostBatchAlerts: true,
            });
          }
        } catch (err) {
          logger.error('[OwnerDashboardClient] post-merge reload failed:', err);
        }
      } else {
        push('Failed to merge: ' + result.error, 'error');
      }
    } finally {
      invalidateInflightOrdersPoll();
      pendingOrderIdsRef.current.delete(orderAId);
      pendingOrderIdsRef.current.delete(orderBId);
      setUpdating(null);
    }
  }, [push, applyOrdersFromSnapshot, applyAdvisorySections, invalidateInflightOrdersPoll]);

  const handleUnbookRapido = useCallback(
    async (orderId: string): Promise<{ success: boolean; error?: string }> => {
      pendingOrderIdsRef.current.add(orderId);
      invalidateInflightOrdersPoll();
      setUpdating(orderId);
      let prevTime: string | null = null;
      setOrders((prev) => {
        const found = prev.find((o) => o.id === orderId);
        prevTime = found?.rapido_booked_at ?? null;
        return prev.map((o) => (o.id === orderId ? ({ ...o, rapido_booked_at: null } as OrderRecord) : o));
      });
      try {
        const result = await unbookRapido(orderId);
        if (!result.success) {
          setOrders((prev) => prev.map((o) => (o.id === orderId ? ({ ...o, rapido_booked_at: prevTime } as OrderRecord) : o)));
          push(result.error ? `Failed to unbook Rapido: ${result.error}` : 'Unbook failed', 'error');
          return { success: false, error: result.error ?? 'Unbook failed' };
        } else {
          push('Rapido booking removed', 'success');
          return { success: true };
        }
      } catch (err) {
        logger.error('unbookRapido failed', err);
        setOrders((prev) => prev.map((o) => (o.id === orderId ? ({ ...o, rapido_booked_at: prevTime } as OrderRecord) : o)));
        push('Failed to unbook Rapido', 'error');
        return { success: false, error: 'Failed to unbook Rapido' };
      } finally {
        invalidateInflightOrdersPoll();
        pendingOrderIdsRef.current.delete(orderId);
        setUpdating(null);
      }
    },
    [push, invalidateInflightOrdersPoll]
  );

  const handleBookRapido = useCallback(async (orderId: string): Promise<{ success: boolean; error?: string }> => {
    pendingOrderIdsRef.current.add(orderId);
    invalidateInflightOrdersPoll();
    setUpdating(orderId);
    const nowIso = new Date().toISOString();
    setOrders((prev) =>
      prev.map((o) => (o.id === orderId ? ({ ...o, rapido_booked_at: nowIso } as OrderRecord) : o))
    );
    try {
      const result = await bookForRapido(orderId);
      if (!result.success) {
        setOrders((prev) =>
          prev.map((o) => (o.id === orderId ? ({ ...o, rapido_booked_at: null } as OrderRecord) : o))
        );
        const error = result.error ?? 'Failed to book Rapido';
        return { success: false, error };
      } else {
        push('Order booked for Rapido', 'success', {
          label: 'Undo',
          onClick: () => { void handleUnbookRapido(orderId); },
        });
        return { success: true };
      }
    } catch {
      setOrders((prev) =>
        prev.map((o) => (o.id === orderId ? ({ ...o, rapido_booked_at: null } as OrderRecord) : o))
      );
      return { success: false, error: 'Failed to book Rapido' };
    } finally {
      invalidateInflightOrdersPoll();
      pendingOrderIdsRef.current.delete(orderId);
      setUpdating(null);
    }
  }, [push, handleUnbookRapido, invalidateInflightOrdersPoll]);

  const handleCancelOrder = useCallback(async (orderId: string, reason: string): Promise<{ success: boolean; error?: string }> => {
    pendingOrderIdsRef.current.add(orderId);
    invalidateInflightOrdersPoll();
    setUpdating(orderId);
    try {
      const result = await cancelOrderByOwner(orderId, reason);
      if (!result.success) {
        return { success: false, error: result.error || 'Failed to cancel order' };
      }
      pendingOrderIdsRef.current.delete(orderId);
      setOrders((prev) => prev.filter((o) => o.id !== orderId));
      setCancelledFetchTick((n) => n + 1);
      push(
        result.warning ? `Order cancelled. ${result.warning}` : 'Order cancelled',
        result.warning ? 'error' : 'success',
      );
      return { success: true };
    } catch (err) {
      logger.error('cancelOrderByOwner failed', err);
      return { success: false, error: 'Failed to cancel order' };
    } finally {
      invalidateInflightOrdersPoll();
      pendingOrderIdsRef.current.delete(orderId);
      setUpdating(null);
    }
  }, [push, invalidateInflightOrdersPoll, setCancelledFetchTick]);

  const handleToggleOnline = useCallback(async (newState: boolean) => {
    setToggleLoading(true);
    setOnline(newState); // Optimistic
    // Same-tab broadcast: the layout bell must silence the moment we go
    // offline, not on its next poll.
    emitDeliveryStatus(newState);
    const result = await toggleOnlineStatus(newState);
    if (!result.success) {
      setOnline(!newState); // Rollback
      emitDeliveryStatus(!newState);
      push('Failed to update status', 'error');
    }
    setToggleLoading(false);
  }, [push]);

  const handlePrintBill = useCallback(async (orderId: string) => {
    const res = await printReceipt('bill', orderId);
    if (!res.ok) {
      push(res.error === PRINT_SKIPPED ? 'Printing requires the desktop app' : 'Print failed: ' + res.error, 'error');
    }
  }, [push]);

  const handlePrintKot = useCallback(async (orderId: string) => {
    const res = await printReceipt('kot', orderId);
    if (!res.ok) {
      push(res.error === PRINT_SKIPPED ? 'Printing requires the desktop app' : 'Print failed: ' + res.error, 'error');
    }
  }, [push]);

  const handleSelectView = useCallback(
    (nextView: '' | 'all') => {
      const params = new URLSearchParams(
        searchParams?.toString() ??
          (typeof window !== 'undefined' ? window.location.search : ''),
      );
      if (nextView === 'all') {
        params.set('view', 'all');
      } else {
        params.delete('view');
      }
      const qs = params.toString();
      if (typeof window !== 'undefined') {
        window.history.pushState(null, '', qs ? `/admin/orders?${qs}` : '/admin/orders');
      }
      setActiveView(nextView);
    },
    [searchParams, setActiveView],
  );

  const handleLoadMoreCancelled = useCallback(async () => {
    if (loadingMoreCancelled || cancelledData.nextPage === null) return;
    const requestId = cancelledActiveRequestRef.current;
    if (!requestId) return;
    const controller = new AbortController();
    cancelledLoadMoreAbortRef.current?.abort();
    cancelledLoadMoreAbortRef.current = controller;
    setLoadingMoreCancelled(true);
    setLoadMoreCancelledError(null);
    try {
      const params = new URLSearchParams({
        view: 'cancelled',
        page: String(cancelledData.nextPage),
      });
      if (cancelledData.query) params.set('cancelled_q', cancelledData.query);
      const res = await fetch(`/api/admin/orders?${params.toString()}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (controller.signal.aborted || cancelledActiveRequestRef.current !== requestId) return;
      if (!res.ok) {
        setLoadMoreCancelledError('Failed to load more cancelled orders.');
        return;
      }
      const body = (await res.json()) as {
        success?: boolean;
        data?: CancelledOrdersPage;
      };
      if (controller.signal.aborted || cancelledActiveRequestRef.current !== requestId) return;
      if (!body?.success || !body.data) {
        setLoadMoreCancelledError('Failed to load more cancelled orders.');
        return;
      }
      const incoming = body.data;
      setCancelledData((prev) => {
        const seen = new Set(prev.orders.map((o) => o.id));
        const appended = incoming.orders.filter((o) => !seen.has(o.id));
        return {
          ...prev,
          orders: [...prev.orders, ...appended],
          returns: { ...prev.returns, ...incoming.returns },
          page: incoming.page,
          nextPage: incoming.nextPage,
        };
      });
    } catch {
      if (controller.signal.aborted || cancelledActiveRequestRef.current !== requestId) return;
      setLoadMoreCancelledError('Failed to load more cancelled orders.');
    } finally {
      if (cancelledLoadMoreAbortRef.current === controller) {
        cancelledLoadMoreAbortRef.current = null;
        setLoadingMoreCancelled(false);
      }
    }
  }, [loadingMoreCancelled, cancelledData.nextPage, cancelledData.query, setCancelledData, setLoadingMoreCancelled, setLoadMoreCancelledError]);

  const handleRetryAll = useCallback(() => {
    allAppliedKeyRef.current = null;
    setAllFetchTick((n) => n + 1);
  }, []);

  const handleLoadMoreAll = useCallback(async () => {
    if (loadingMoreAll || !allData || allData.nextPage === null) return;
    const requestKey = allActiveKeyRef.current;
    if (!requestKey) return;
    const controller = new AbortController();
    allLoadMoreAbortRef.current?.abort();
    allLoadMoreAbortRef.current = controller;
    setLoadingMoreAll(true);
    setLoadMoreAllError(null);
    try {
      const params = new URLSearchParams({
        view: 'all',
        page: String(allData.nextPage),
      });
      if (allData.query) params.set('q', allData.query);
      if (allData.start) params.set('start', allData.start);
      if (allData.end) params.set('end', allData.end);
      const res = await fetch(`/api/admin/orders?${params.toString()}`, {
        cache: 'no-store',
        signal: controller.signal,
      });
      if (controller.signal.aborted || allActiveKeyRef.current !== requestKey) return;
      if (!res.ok) {
        setLoadMoreAllError('Failed to load more orders.');
        return;
      }
      const body = (await res.json()) as {
        success?: boolean;
        data?: CompletedOrdersPage;
      };
      if (controller.signal.aborted || allActiveKeyRef.current !== requestKey) return;
      if (!body?.success || !body.data) {
        setLoadMoreAllError('Failed to load more orders.');
        return;
      }
      const incoming = body.data;
      setAllData((prev) => {
        if (!prev) return incoming;
        const seen = new Set(prev.orders.map((o) => o.id));
        const appended = incoming.orders.filter((o) => !seen.has(o.id));
        return {
          ...prev,
          orders: [...prev.orders, ...appended],
          page: incoming.page,
          nextPage: incoming.nextPage,
        };
      });
    } catch {
      if (controller.signal.aborted || allActiveKeyRef.current !== requestKey) return;
      setLoadMoreAllError('Failed to load more orders.');
    } finally {
      if (allLoadMoreAbortRef.current === controller) {
        allLoadMoreAbortRef.current = null;
        setLoadingMoreAll(false);
      }
    }
  }, [loadingMoreAll, allData]);

  const handleSelectAllRange = useCallback((range: { start: string; end: string }) => {
    setAllRange(range);
  }, []);

  const prevIsAllViewRef = useRef(isAllView);
  useEffect(() => {
    if (isAllView && !prevIsAllViewRef.current) {
      const clean = sanitizeOrderSearchQuery(searchQuery);
      allAppliedKeyRef.current = null;
      setAllData(null);
      if (allSearchInput !== searchQuery || allAppliedQuery !== clean) {
        setAllSearchInput(searchQuery);
        setAllAppliedQuery(clean);
        setAllFetchTick((n) => n + 1);
      }
    }
    prevIsAllViewRef.current = isAllView;
  }, [isAllView, searchQuery, allSearchInput, allAppliedQuery]);

  const confirmedOrders = orders.filter(o => o.order_status === 'confirmed');
  const activeOrders = orders.filter(o => o.order_status === 'preparing' || o.order_status === 'ready');
  const currentOrders = [...confirmedOrders, ...activeOrders];
  const dispatchedOrders = orders.filter(o => o.order_status === 'out_for_delivery');

  return (
    <div className="space-y-8 pb-32 relative">
      {/* Online Toggle */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-heading text-3xl font-bold tracking-tight text-slate-900">Owner Dashboard</h1>
          <p className="text-slate-500 font-medium tracking-wide">Manage orders, prep, and dispatch</p>
          <a
            href="/admin/settlements"
            className="text-xs font-semibold uppercase tracking-wide text-primary hover:text-primary/80 underline underline-offset-4"
          >
            View Rider Payouts
          </a>
        </div>
        <OnlineToggle online={online} loading={toggleLoading} onChange={handleToggleOnline} />
      </div>

      {/* Plan usage meter — advisory; renders nothing if usage is unavailable */}
      <PlanUsageBanner usage={usage} snapshotManaged={true} />

      {/* Top view switcher: live Orders board vs lazy read-only All Orders log */}
      <div role="tablist" aria-label="Orders views" className="inline-flex items-center gap-1 rounded-full bg-slate-100 p-1">
        <button
          type="button"
          role="tab"
          aria-selected={!isAllView}
          onClick={() => handleSelectView('')}
          className={`px-4 py-1.5 rounded-full text-xs font-semibold transition-all ${
            !isAllView
              ? 'bg-[#E61D49] text-white shadow-sm'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          Orders
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={isAllView}
          onClick={() => handleSelectView('all')}
          className={`px-4 py-1.5 rounded-full text-xs font-semibold transition-all ${
            isAllView
              ? 'bg-[#E61D49] text-white shadow-sm'
              : 'text-slate-600 hover:text-slate-900'
          }`}
        >
          All Orders
        </button>
      </div>

      {isAllView ? (
        <CompletedOrdersTable
          data={allData}
          loading={allLoading}
          error={allError}
          onRetry={handleRetryAll}
          onLoadMore={handleLoadMoreAll}
          loadingMore={loadingMoreAll}
          loadMoreError={loadMoreAllError}
          searchValue={allSearchInput}
          onSearchValueChange={setAllSearchInput}
          range={
            allRange ??
            (allData?.start && allData.end
              ? { start: allData.start, end: allData.end }
              : null)
          }
          onRangeSelect={handleSelectAllRange}
        />
      ) : (
        <>
          {/* Section 1: Current Orders (Pending Acceptance + Kitchen combined) */}
          <section id="current-orders-section">
            <h3 className="text-sm font-semibold text-slate-400 uppercase tracking-[0.08em] mb-6 flex items-center gap-3">
              <ChefHat size={16} className="text-primary" /> Current Orders ({currentOrders.length})
            </h3>
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
              <AnimatePresence mode="popLayout">
                {currentOrders.map((order) => (
                  <OrderCard
                    key={order.id}
                    order={order}
                    updating={updating === order.id}
                    onAccept={handleAccept}
                    onFoodReady={handleFoodReady}
                    onDispatch={handleDispatch}
                    onMarkDelivered={handleMarkDelivered}
                    onConfirmDeliveryOverride={handleConfirmDeliveryOverride}
                    recommendation={recommendations.get(order.id)}
                    anchorFriendlyId={
                      (() => {
                        const rec = recommendations.get(order.id);
                        if (!rec) return undefined;
                        return orders.find((o) => o.id === rec.orderAId)?.friendly_id || undefined;
                      })()
                    }
                    onCombine={handleCombine}
                    combinedRiderName={combinedNames.get(order.id)}
                    mergeAlert={lostBatchAlerts.get(order.id)}
                    onMerge={handleMerge}
                    onBookRapido={handleBookRapido}
                    onUnbookRapido={handleUnbookRapido}
                    dispatchError={dispatchErrors.get(order.id) ?? null}
                    onPrintBill={printReady ? handlePrintBill : undefined}
                    onPrintKot={printReady ? handlePrintKot : undefined}
                    onCancelOrder={handleCancelOrder}
                  />
                ))}
              </AnimatePresence>
            </div>
            {currentOrders.length === 0 && (
              <div className="text-center py-20 bg-slate-50/50 rounded-[2.5rem] border border-dashed border-slate-200">
                <p className="text-slate-400 font-bold uppercase tracking-wide text-xs">No active orders in kitchen</p>
              </div>
            )}
          </section>

          {/* Section 2: Dispatched Orders (Out for Delivery) */}
          <section id="dispatched-orders-section">
            <h3 className="text-sm font-semibold text-slate-400 uppercase tracking-[0.08em] mb-6 flex items-center gap-3">
              <Truck size={16} /> Dispatched Orders ({dispatchedOrders.length})
            </h3>
            {dispatchedOrders.length > 0 ? (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-5">
                <AnimatePresence mode="popLayout">
                  {dispatchedOrders.map((order) => (
                    <OrderCard
                      key={order.id}
                      order={order}
                      updating={updating === order.id}
                      onAccept={handleAccept}
                      onFoodReady={handleFoodReady}
                      onDispatch={handleDispatch}
                      onMarkDelivered={handleMarkDelivered}
                      onConfirmDeliveryOverride={handleConfirmDeliveryOverride}
                      onBookRapido={handleBookRapido}
                      onUnbookRapido={handleUnbookRapido}
                      dispatchError={dispatchErrors.get(order.id) ?? null}
                      onPrintBill={printReady ? handlePrintBill : undefined}
                      onPrintKot={printReady ? handlePrintKot : undefined}
                      onCancelOrder={handleCancelOrder}
                    />
                  ))}
                </AnimatePresence>
              </div>
            ) : (
              <div className="text-center py-12 bg-slate-50/50 rounded-[2rem] border border-dashed border-slate-200">
                <p className="text-slate-400 font-bold uppercase tracking-wide text-xs">No orders out for delivery</p>
              </div>
            )}
          </section>

          {/* Section 3: Cancelled / pending-return handoff cards */}
          <div id="cancelled-orders-section" ref={cancelledSectionRef} tabIndex={-1} className="scroll-mt-24 space-y-8">
            <CancelledOrdersSection
              data={cancelledData}
              searchValue={cancelledSearchInput}
              onSearchValueChange={setCancelledSearchInput}
              searching={cancelledSearching}
              onLoadMore={handleLoadMoreCancelled}
              loadingMore={loadingMoreCancelled}
              loadMoreError={loadMoreCancelledError}
              onReturnResolved={handleReturnResolved}
            />
          </div>
        </>
      )}
    </div>
  );
}

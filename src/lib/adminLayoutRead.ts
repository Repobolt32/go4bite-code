import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { OWNER_ORDER_COLUMNS, type OwnerOrderRow } from '@/lib/ownerOrderColumns';
import { CANCEL_FREE_WINDOW_SECONDS, isReleasedForOwner } from '@/lib/cancellation';
import { logger } from '@/lib/logger';
import type { OrderRow } from '@/types/orders';

export interface AutoCompletedOrderRow {
  id: string;
  auto_completed_at: string;
}

export type AdminLayoutSnapshotSection =
  | 'settings'
  | 'confirmedOrders'
  | 'cancelledOrders'
  | 'autoCompleted';

export interface AdminLayoutSnapshotOptions {
  includeSettings?: boolean;
  includeConfirmed?: boolean;
  includeCancelled?: boolean;
  includeAutoCompleted?: boolean;
}

export interface AdminLayoutSnapshotData {
  deliveryEnabled: boolean;
  confirmedOrders: OwnerOrderRow[];
  freeWindowSeconds: number;
  cancelledOrders: OrderRow[];
  autoCompleted: AutoCompletedOrderRow[];
  failed?: Partial<Record<AdminLayoutSnapshotSection, string>>;
}

export async function readConfirmedOrders(): Promise<{
  success: boolean;
  data?: OwnerOrderRow[];
  error?: string;
  freeWindowSeconds?: number;
}> {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select(OWNER_ORDER_COLUMNS)
    .is('deleted_at', null)
    .eq('order_status', 'confirmed')
    .order('created_at', { ascending: true });

  if (error) {
    return { success: false, error: error.message };
  }

  const nowMs = Date.now();
  const typedData = (data ?? []) as unknown as OwnerOrderRow[];
  const rows = typedData.filter((order) => isReleasedForOwner(order, nowMs));

  return { success: true, data: rows, freeWindowSeconds: CANCEL_FREE_WINDOW_SECONDS };
}

export async function readTodayCancelledOrders(): Promise<{
  success: boolean;
  data?: OrderRow[];
  error?: string;
}> {
  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('id, friendly_id, customer_name, customer_phone, order_status, cancelled_by, cancel_reason, customer_help_message, created_at')
    .eq('order_status', 'cancelled')
    .gte('created_at', startOfToday.toISOString())
    .order('created_at', { ascending: false });

  if (error || !data) {
    return { success: false, error: error?.message ?? 'Failed to load cancelled orders' };
  }
  return { success: true, data: data as OrderRow[] };
}

export async function readAutoCompletedOrders(): Promise<{
  success: boolean;
  data?: AutoCompletedOrderRow[];
  error?: string;
}> {
  try {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const { data, error } = await supabaseAdmin
      .from('orders')
      .select('id, auto_completed_at')
      .not('auto_completed_at', 'is', null)
      .gte('auto_completed_at', since)
      .order('auto_completed_at', { ascending: false })
      .limit(10);

    if (error) return { success: false, error: error.message };
    return { success: true, data: (data as AutoCompletedOrderRow[]) ?? [] };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Failed to load auto-completed orders',
    };
  }
}

async function readDeliveryEnabled(): Promise<{
  success: boolean;
  deliveryEnabled?: boolean;
  error?: string;
}> {
  try {
    const { data, error } = await supabaseAdmin
      .from('app_settings')
      .select('delivery_enabled')
      .eq('id', 'global')
      .single();

    if (error) return { success: false, error: error.message };
    return { success: true, deliveryEnabled: data?.delivery_enabled ?? true };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Failed to load app settings',
    };
  }
}

/**
 * Shared unauthenticated reader for AdminLayout snapshot state.
 * Callers must enforce verifyAdminSession() before invoking.
 */
export async function readAdminLayoutSnapshot(
  options: AdminLayoutSnapshotOptions = {},
): Promise<{ success: boolean; data?: AdminLayoutSnapshotData; error?: string }> {
  const includeSettings = options.includeSettings !== false;
  const includeConfirmed = options.includeConfirmed !== false;
  const includeCancelled = options.includeCancelled !== false;
  const includeAutoCompleted = options.includeAutoCompleted !== false;

  type SettingsResult = { success: boolean; deliveryEnabled?: boolean; error?: string };
  type ConfirmedResult = {
    success: boolean;
    data?: OwnerOrderRow[];
    error?: string;
    freeWindowSeconds?: number;
  };
  type CancelledResult = { success: boolean; data?: OrderRow[]; error?: string };
  type AutoCompletedResult = {
    success: boolean;
    data?: AutoCompletedOrderRow[];
    error?: string;
  };

  const settingsRead: Promise<SettingsResult> = includeSettings
    ? readDeliveryEnabled().catch((err) => {
        logger.error('[readAdminLayoutSnapshot] settings failed:', err);
        return { success: false, error: 'Settings unavailable' };
      })
    : Promise.resolve({ success: true, deliveryEnabled: true });

  const confirmedRead: Promise<ConfirmedResult> = includeConfirmed
    ? readConfirmedOrders().catch((err) => {
        logger.error('[readAdminLayoutSnapshot] confirmed orders failed:', err);
        return { success: false, error: 'Confirmed orders unavailable' };
      })
    : Promise.resolve({
        success: true,
        data: [],
        freeWindowSeconds: CANCEL_FREE_WINDOW_SECONDS,
      });

  const cancelledRead: Promise<CancelledResult> = includeCancelled
    ? readTodayCancelledOrders().catch((err) => {
        logger.error('[readAdminLayoutSnapshot] cancelled orders failed:', err);
        return { success: false, error: 'Cancelled orders unavailable' };
      })
    : Promise.resolve({ success: true, data: [] });

  const autoCompletedRead: Promise<AutoCompletedResult> = includeAutoCompleted
    ? readAutoCompletedOrders().catch((err) => {
        logger.error('[readAdminLayoutSnapshot] auto-completed orders failed:', err);
        return { success: false, error: 'Auto-completed orders unavailable' };
      })
    : Promise.resolve({ success: true, data: [] });

  const [settingsResult, confirmedResult, cancelledResult, autoResult] = await Promise.all([
    settingsRead,
    confirmedRead,
    cancelledRead,
    autoCompletedRead,
  ]);

  const failed: Partial<Record<AdminLayoutSnapshotSection, string>> = {};
  if (!settingsResult.success) failed.settings = settingsResult.error ?? 'Settings unavailable';
  if (!confirmedResult.success) {
    failed.confirmedOrders = confirmedResult.error ?? 'Confirmed orders unavailable';
  }
  if (!cancelledResult.success) {
    failed.cancelledOrders = cancelledResult.error ?? 'Cancelled orders unavailable';
  }
  if (!autoResult.success) {
    failed.autoCompleted = autoResult.error ?? 'Auto-completed orders unavailable';
  }

  const data: AdminLayoutSnapshotData = {
    deliveryEnabled: settingsResult.success ? (settingsResult.deliveryEnabled ?? true) : true,
    confirmedOrders: confirmedResult.success ? (confirmedResult.data ?? []) : [],
    freeWindowSeconds: confirmedResult.freeWindowSeconds ?? CANCEL_FREE_WINDOW_SECONDS,
    cancelledOrders: cancelledResult.success ? (cancelledResult.data ?? []) : [],
    autoCompleted: autoResult.success ? (autoResult.data ?? []) : [],
  };
  if (Object.keys(failed).length > 0) data.failed = failed;

  return { success: true, data };
}

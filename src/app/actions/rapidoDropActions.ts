'use server';

import { verifyAdminSession } from '@/lib/auth';
import { supabaseAdmin } from '@/lib/supabaseAdmin';
import { isValidUUID } from '@/lib/validation';
import {
  getRapidoDropBaseUrl,
  isRapidoDropEligible,
  signRapidoDropToken,
} from '@/lib/rapidoDropToken';

export interface RapidoDropUrlData {
  url: string;
  expiresAt: string;
}

export interface RapidoDropUrlResult {
  success: boolean;
  data?: RapidoDropUrlData;
  error?: string;
}

export async function createRapidoDropUrl(orderId: string): Promise<RapidoDropUrlResult> {
  const auth = await verifyAdminSession();
  if (!auth.success) {
    return { success: false, error: 'Unauthorized' };
  }

  if (typeof orderId !== 'string' || !isValidUUID(orderId)) {
    return { success: false, error: 'Invalid order ID' };
  }

  const { data: order, error } = await supabaseAdmin
    .from('orders')
    .select('order_status, rider_id, deleted_at')
    .eq('id', orderId)
    .maybeSingle();

  if (error) {
    return { success: false, error: 'Failed to load order' };
  }
  if (!order) {
    return { success: false, error: 'Order not found' };
  }
  if (!isRapidoDropEligible(order)) {
    return {
      success: false,
      error: 'Drop link is only available for preparing or ready orders with no rider assigned',
    };
  }

  const baseUrl = getRapidoDropBaseUrl();
  if (!baseUrl) {
    return { success: false, error: 'App URL is not configured' };
  }

  const { token, expiresAt } = await signRapidoDropToken(orderId);
  return {
    success: true,
    data: {
      url: `${baseUrl}/drop/${token}`,
      expiresAt,
    },
  };
}

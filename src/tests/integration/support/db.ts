import { randomInt, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { createClient } from '@supabase/supabase-js';
import { integrationEnv } from './env';
import { deleteLedgerAllocationsForReturns, deleteLedgerRowsForRider } from '../../support/ledgerCleanup';

/**
 * Service-role client used to seed and inspect fixtures against the hosted
 * Supabase project configured in .env.
 */
export const supabaseAdmin = createClient(
  integrationEnv.supabaseUrl,
  integrationEnv.serviceKey,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

/** Anon RLS probe client. */
export const supabaseAnon = createClient(
  integrationEnv.supabaseUrl,
  integrationEnv.anonKey,
  { auth: { persistSession: false, autoRefreshToken: false } }
);

export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${randomInt(1000, 9999)}`;
}

/** 10-digit Indian mobile shape, unique per fixture. */
export function uniquePhone(prefix = '98'): string {
  return `${prefix}${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
}

let cachedRestaurantId: string | null = null;

export async function resolveRestaurantId(): Promise<string> {
  if (cachedRestaurantId) return cachedRestaurantId;
  const { data, error } = await supabaseAdmin
    .from('restaurants')
    .select('id')
    .eq('restaurant_id', integrationEnv.restoId)
    .maybeSingle();
  if (error || !data) {
    throw new Error(
      `[integration] Restaurant tenant "${integrationEnv.restoId}" not found: ${error?.message ?? 'no row'}`
    );
  }
  cachedRestaurantId = data.id as string;
  return cachedRestaurantId;
}

export interface IntegrationRider {
  id: string;
  name: string;
  phone: string;
  username: string;
  password: string;
}

export async function createRider(options: {
  name: string;
  phone: string;
  password?: string;
  isOnline?: boolean;
  isActive?: boolean;
  tokenVersion?: number;
  currentLocation?: { lat: number; lng: number } | null;
}): Promise<IntegrationRider> {
  const password = options.password ?? 'integration-rider-pass';
  const username = `${options.name.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_${uniqueSuffix()}`;
  const passwordHash = await bcrypt.hash(password, 10);
  const payload: Record<string, unknown> = {
    name: options.name,
    phone: options.phone,
    username,
    password_hash: passwordHash,
    is_active: options.isActive ?? true,
    is_online: options.isOnline ?? false,
    token_version: options.tokenVersion ?? 0,
    total_settled: 0,
    total_earnings: 0,
    total_deliveries: 0,
  };
  if (options.currentLocation) {
    payload.current_location = options.currentLocation;
    payload.location_updated_at = new Date().toISOString();
  }
  const { data, error } = await supabaseAdmin
    .from('riders')
    .insert(payload)
    .select('id, name, phone')
    .single();
  if (error || !data) {
    throw new Error(`[integration] Failed to create rider: ${error?.message ?? 'no row'}`);
  }
  return {
    id: data.id as string,
    name: data.name as string,
    phone: data.phone as string,
    username,
    password,
  };
}

export async function deleteRider(riderId: string): Promise<void> {
  await deleteLedgerRowsForRider(riderId);
  await supabaseAdmin.from('rider_settlements').delete().eq('rider_id', riderId);
  await supabaseAdmin.from('rider_locations').delete().eq('rider_id', riderId);
  await supabaseAdmin.from('batches').delete().eq('rider_id', riderId);
  await supabaseAdmin.from('riders').delete().eq('id', riderId);
}

export interface SeedMenuItemInput {
  name: string;
  price: number;
  isAvailable?: boolean;
}

export async function createMenuItem(input: SeedMenuItemInput): Promise<{
  id: string;
  name: string;
  price: number;
}> {
  const { data, error } = await supabaseAdmin
    .from('menu_items')
    .insert({
      name: input.name,
      price: input.price,
      is_available: input.isAvailable ?? true,
      category_id: null,
    })
    .select('id, name, price')
    .single();
  if (error || !data) {
    throw new Error(`[integration] Failed to create menu item: ${error?.message ?? 'no row'}`);
  }
  return { id: data.id as string, name: data.name as string, price: Number(data.price) };
}

export async function deleteMenuItem(menuItemId: string): Promise<void> {
  await supabaseAdmin.from('menu_items').delete().eq('id', menuItemId);
}

export interface SeedOrderInput {
  customerName: string;
  phone: string;
  orderStatus: string;
  paymentMethod?: 'cod' | 'online';
  paymentStatus?: string;
  totalAmount?: number;
  deliveryFee?: number;
  discountAmount?: number;
  taxAmount?: number;
  taxRate?: number;
  distanceKm?: number;
  durationSeconds?: number | null;
  lat?: number | null;
  lng?: number | null;
  riderId?: string | null;
  riderEarning?: number | null;
  riderBasePay?: number | null;
  riderReturnPay?: number | null;
  riderPeakPay?: number | null;
  createdAt?: string;
  updatedAt?: string;
  acceptedAt?: string | null;
  riderAcceptedAt?: string | null;
  prepDeadline?: string | null;
  etaMinutes?: number | null;
  etaLastUpdated?: string | null;
  foodReadyAt?: string | null;
  paidAt?: string | null;
  deliveredAt?: string | null;
  pickupOtpVerifiedAt?: string | null;
  deliveryCodeRequired?: boolean;
  withDeliveryCode?: boolean;
  razorpayPaymentId?: string | null;
  razorpayOrderId?: string | null;
  idempotencyKey?: string | null;
  cancellationStage?: number | null;
  cancellationRefundAmount?: number | null;
  whatsappOptIn?: boolean;
  restaurantId?: string;
  items?: Array<{ id?: string; name: string; price: number; quantity: number }>;
}

/** Insert an order with explicit state for integration fixtures. */
export async function seedOrder(input: SeedOrderInput): Promise<string> {
  const restaurantId = input.restaurantId ?? (await resolveRestaurantId());
  const nowIso = new Date().toISOString();
  const payload: Record<string, unknown> = {
    restaurant_id: restaurantId,
    customer_name: input.customerName,
    customer_phone: input.phone,
    delivery_address: '21 Integration Test Street, Test City',
    items: input.items ?? [{ name: 'Integration Probe Dish', price: 200, quantity: 1 }],
    total_amount: input.totalAmount ?? 240,
    delivery_fee: input.deliveryFee ?? 40,
    discount_amount: input.discountAmount ?? 0,
    tax_amount: input.taxAmount ?? 0,
    tax_rate: input.taxRate ?? 0,
    distance_km: input.distanceKm ?? 3,
    duration_seconds: input.durationSeconds ?? null,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
    payment_method: input.paymentMethod ?? 'cod',
    payment_status: input.paymentStatus ?? 'pending',
    order_status: input.orderStatus,
    rider_id: input.riderId ?? null,
    rider_earning: input.riderEarning ?? null,
    rider_base_pay: input.riderBasePay ?? null,
    rider_return_pay: input.riderReturnPay ?? null,
    rider_peak_pay: input.riderPeakPay ?? null,
    delivery_code_required: input.withDeliveryCode ? false : (input.deliveryCodeRequired ?? false),
    created_at: input.createdAt ?? nowIso,
    updated_at: input.updatedAt ?? nowIso,
  };
  if (input.paidAt !== undefined) payload.paid_at = input.paidAt;
  if (input.deliveredAt !== undefined) payload.delivered_at = input.deliveredAt;
  if (input.acceptedAt !== undefined) payload.accepted_at = input.acceptedAt;
  if (input.riderAcceptedAt !== undefined) payload.rider_accepted_at = input.riderAcceptedAt;
  if (input.prepDeadline !== undefined) payload.prep_deadline = input.prepDeadline;
  if (input.etaMinutes !== undefined) payload.eta_minutes = input.etaMinutes;
  if (input.etaLastUpdated !== undefined) payload.eta_last_updated = input.etaLastUpdated;
  if (input.foodReadyAt !== undefined) payload.food_ready_at = input.foodReadyAt;
  if (input.pickupOtpVerifiedAt !== undefined) {
    payload.pickup_otp_verified_at = input.pickupOtpVerifiedAt;
  }
  if (input.razorpayPaymentId !== undefined) {
    payload.razorpay_payment_id = input.razorpayPaymentId;
  }
  if (input.razorpayOrderId !== undefined) {
    payload.razorpay_order_id = input.razorpayOrderId;
  }
  if (input.idempotencyKey !== undefined) payload.idempotency_key = input.idempotencyKey;
  if (input.cancellationStage !== undefined) {
    payload.cancellation_stage = input.cancellationStage;
  }
  if (input.cancellationRefundAmount !== undefined) {
    payload.cancellation_refund_amount = input.cancellationRefundAmount;
  }
  if (input.whatsappOptIn !== undefined) {
    payload.whatsapp_opt_in = input.whatsappOptIn;
  }
  const { data, error } = await supabaseAdmin
    .from('orders')
    .insert(payload)
    .select('id')
    .single();
  if (error || !data) {
    throw new Error(`[integration] Failed to seed order: ${error?.message ?? 'no row'}`);
  }
  const orderId = data.id as string;
  if (input.withDeliveryCode) {
    const { buildDeliveryCode } = await import('@/lib/deliveryCode');
    const bundle = buildDeliveryCode(orderId);
    const { error: codeError } = await supabaseAdmin
      .from('orders')
      .update({
        delivery_code_hash: bundle.hash,
        delivery_code_encrypted: bundle.encrypted,
        delivery_code_required: input.deliveryCodeRequired ?? true,
      })
      .eq('id', orderId);
    if (codeError) {
      throw new Error(`[integration] Failed to seed delivery code: ${codeError.message}`);
    }
  }
  return orderId;
}

export interface IntegrationOrderRow {
  id: string;
  order_status: string | null;
  payment_status: string | null;
  payment_method: string | null;
  refund_status: string | null;
  refunded_amount: number | null;
  rider_id: string | null;
  rider_earning: number | null;
  rider_base_pay: number | null;
  rider_return_pay: number | null;
  rider_peak_pay: number | null;
  total_amount: number;
  delivery_fee: number | null;
  discount_amount: number | null;
  tax_amount: number | null;
  cancellation_stage: number | null;
  cancellation_refund_amount: number | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  accepted_at: string | null;
  rider_accepted_at: string | null;
  prep_deadline: string | null;
  food_ready_at: string | null;
  eta_minutes: number | null;
  eta_last_updated: string | null;
  duration_seconds: number | null;
  distance_km: number | null;
  batch_id: string | null;
  batch_index: number | null;
  restaurant_id: string | null;
  delivered_at: string | null;
  pickup_otp_verified_at: string | null;
  rider_started_at: string | null;
  manual_dispatch: boolean | null;
  delivery_code_verified_at: string | null;
  delivery_code_required: boolean;
  idempotency_key: string | null;
  razorpay_payment_id: string | null;
  razorpay_order_id: string | null;
  created_at: string | null;
  paid_at: string | null;
}

export async function getOrder(orderId: string): Promise<IntegrationOrderRow> {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('*')
    .eq('id', orderId)
    .single();
  if (error || !data) {
    throw new Error(`[integration] Failed to read order ${orderId}: ${error?.message ?? 'no row'}`);
  }
  return data as unknown as IntegrationOrderRow;
}

export async function getOrderItems(orderId: string): Promise<
  Array<{ menu_item_id: string | null; price_at_order: number; quantity: number }>
> {
  const { data, error } = await supabaseAdmin
    .from('order_items')
    .select('menu_item_id, price_at_order, quantity')
    .eq('order_id', orderId);
  if (error) {
    throw new Error(`[integration] Failed to read order items: ${error.message}`);
  }
  return (data ?? []) as Array<{
    menu_item_id: string | null;
    price_at_order: number;
    quantity: number;
  }>;
}

export async function countOrdersBy(filters: Record<string, string | number>): Promise<number> {
  let query = supabaseAdmin.from('orders').select('id', { count: 'exact', head: true });
  for (const [column, value] of Object.entries(filters)) {
    query = query.eq(column, value);
  }
  const { count, error } = await query;
  if (error) throw new Error(`[integration] Failed to count orders: ${error.message}`);
  return count ?? 0;
}

export async function deleteOrder(orderId: string): Promise<void> {
  await supabaseAdmin.from('order_return_otps').delete().eq('order_id', orderId);
  const { data: returnRows } = await supabaseAdmin
    .from('order_returns')
    .select('id')
    .eq('order_id', orderId);
  const returnIds = (returnRows ?? []).map((row) => row.id as string);
  if (returnIds.length > 0) {
    await deleteLedgerAllocationsForReturns(returnIds);
  }
  await supabaseAdmin.from('order_returns').delete().eq('order_id', orderId);
  await supabaseAdmin.from('order_pickup_otps').delete().eq('order_id', orderId);
  await supabaseAdmin.from('order_pickup_codes').delete().eq('order_id', orderId);
  await supabaseAdmin.from('whatsapp_outbox').delete().eq('order_id', orderId);
  await supabaseAdmin.from('order_items').delete().eq('order_id', orderId);
  const { error } = await supabaseAdmin.from('orders').delete().eq('id', orderId);
  if (error) throw new Error(`[integration] Failed to delete order ${orderId}: ${error.message}`);
}

export async function deleteOrdersByPhones(phones: string[]): Promise<void> {
  if (phones.length === 0) return;
  const { data, error } = await supabaseAdmin
    .from('orders')
    .select('id')
    .in('customer_phone', phones);
  if (error) throw new Error(`[integration] Failed to look up orders by phone: ${error.message}`);
  for (const row of data ?? []) {
    await deleteOrder(row.id as string);
  }
}

export async function deleteCustomerByPhones(phones: string[]): Promise<void> {
  if (phones.length === 0) return;
  await supabaseAdmin.from('customers').delete().in('phone', phones);
}

export async function deleteWebhookEvents(eventIds: string[]): Promise<void> {
  if (eventIds.length === 0) return;
  await supabaseAdmin.from('webhook_events').delete().in('event_id', eventIds);
}

export interface SeedBatchInput {
  orderAId: string;
  orderBId: string;
  riderId: string;
  riderPhone: string;
  stopOrder?: [string, string];
  earningA: number;
  earningB: number;
  basePayA?: number;
  returnPayA?: number;
  basePayB?: number;
  returnPayB?: number;
  tripKm?: number;
  heldPair?: boolean;
  createdBy?: string;
}

/** Seed a combined trip with explicit batch/order rows (manual owner merge removed). */
export async function seedBatch(input: SeedBatchInput): Promise<string> {
  const batchId = randomUUID();
  const stopOrder = input.stopOrder ?? [input.orderAId, input.orderBId];
  const { error: batchError } = await supabaseAdmin.from('batches').insert({
    id: batchId,
    rider_id: input.riderId,
    order_ids: [input.orderAId, input.orderBId],
    stop_order: stopOrder,
    trip_distance_km: input.tripKm ?? 2.8,
    trip_dead_miles: 0,
    created_by: input.createdBy ?? 'integration-test',
  });
  if (batchError) throw new Error(`[integration] Failed to seed batch: ${batchError.message}`);

  const applyMember = async (
    orderId: string,
    batchIndex: number,
    earning: number,
    basePay: number | undefined,
    returnPay: number | undefined,
    riderFields: { riderId?: string; riderPhone: string } | null,
  ) => {
    const patch: Record<string, unknown> = {
      batch_id: batchId,
      batch_index: batchIndex,
      rider_earning: earning,
    };
    if (basePay != null) patch.rider_base_pay = basePay;
    if (returnPay != null) patch.rider_return_pay = returnPay;
    if (riderFields?.riderId !== undefined) patch.rider_id = riderFields.riderId;
    if (riderFields) patch.rider_phone = riderFields.riderPhone;
    const { error } = await supabaseAdmin.from('orders').update(patch).eq('id', orderId);
    if (error) throw new Error(`[integration] Failed to attach order ${orderId} to batch: ${error.message}`);
  };

  try {
    await applyMember(input.orderAId, 1, input.earningA, input.basePayA, input.returnPayA, null);
    await applyMember(
      input.orderBId,
      2,
      input.earningB,
      input.basePayB,
      input.returnPayB,
      input.heldPair
        ? { riderPhone: input.riderPhone }
        : { riderId: input.riderId, riderPhone: input.riderPhone },
    );
  } catch (error) {
    await supabaseAdmin.from('orders').update({ batch_id: null, batch_index: null }).eq('batch_id', batchId);
    await supabaseAdmin.from('batches').delete().eq('id', batchId);
    throw error;
  }
  return batchId;
}

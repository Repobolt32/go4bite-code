import { randomInt, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { createClient } from '@supabase/supabase-js';
import { buildDeliveryCode } from '../../../lib/deliveryCode';
import { CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET } from '../../../lib/customerUnavailable';
import { encryptPickupOtp, generateOtpCode, hashPickupOtp } from '../../../lib/pickupOtp';
import { e2eEnv } from './env';
import { deleteLedgerAllocationsForReturns, deleteLedgerRowsForRider } from '../../support/ledgerCleanup';

export const supabase = createClient(e2eEnv.supabaseUrl, e2eEnv.supabaseServiceKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});

export function uniqueSuffix(): string {
  return `${Date.now().toString(36)}${randomInt(1000, 9999)}`;
}

/** 10-digit Indian mobile shape; unique enough for a test run. */
export function uniquePhone(prefix = '98'): string {
  return `${prefix}${String(randomInt(0, 100_000_000)).padStart(8, '0')}`;
}

let cachedRestaurantId: string | null = null;

export async function resolveRestaurantId(): Promise<string> {
  if (cachedRestaurantId) return cachedRestaurantId;
  const { data, error } = await supabase
    .from('restaurants')
    .select('id')
    .eq('restaurant_id', e2eEnv.restoId)
    .maybeSingle();
  if (error || !data) {
    throw new Error(
      `[e2e] Restaurant tenant "${e2eEnv.restoId}" not found: ${error?.message ?? 'no row'}`
    );
  }
  cachedRestaurantId = data.id as string;
  return cachedRestaurantId;
}

export interface E2ERider {
  id: string;
  name: string;
  phone: string;
  password: string;
}

export async function createRider(options: {
  name: string;
  phone: string;
  password?: string;
  isOnline?: boolean;
}): Promise<E2ERider> {
  const password = options.password ?? 'e2e-rider-pass';
  const passwordHash = await bcrypt.hash(password, 10);
  const { data, error } = await supabase
    .from('riders')
    .insert({
      name: options.name,
      phone: options.phone,
      username: options.name,
      password_hash: passwordHash,
      is_active: true,
      is_online: options.isOnline ?? false,
    })
    .select('id, name, phone')
    .single();
  if (error || !data) {
    throw new Error(`[e2e] Failed to create rider: ${error?.message ?? 'no row'}`);
  }
  return {
    id: data.id as string,
    name: data.name as string,
    phone: data.phone as string,
    password,
  };
}

export interface OrderRow {
  id: string;
  order_status: string;
  payment_status: string | null;
  payment_method: string | null;
  rider_id: string | null;
  rider_earning: number | null;
  lat: number | null;
  lng: number | null;
  total_amount: number | null;
  delivery_fee: number | null;
  delivered_at: string | null;
  pickup_otp_verified_at: string | null;
  delivery_code_verified_at: string | null;
  delivery_code_required: boolean | null;
  cancelled_by: string | null;
  cancellation_stage: number | null;
  cancellation_refund_amount: number | null;
  created_at: string | null;
  paid_at: string | null;
  razorpay_order_id: string | null;
  razorpay_payment_id: string | null;
  manual_dispatch: boolean | null;
  manual_dispatch_note: string | null;
  accepted_at: string | null;
  food_ready_at: string | null;
  rider_started_at: string | null;
  batch_id: string | null;
  batch_index: number | null;
  delivery_override_at: string | null;
  delivery_override_reason: string | null;
  delivery_override_by: string | null;
  idempotency_key: string | null;
  cancel_reason: string | null;
  restaurant_arrived_at?: string | null;
  restaurant_arrival_lat?: number | null;
  restaurant_arrival_lng?: number | null;
  batching_suppressed_at?: string | null;
}

const ORDER_COLUMNS = [
  'id',
  'order_status',
  'payment_status',
  'payment_method',
  'rider_id',
  'rider_earning',
  'lat',
  'lng',
  'total_amount',
  'delivery_fee',
  'delivered_at',
  'pickup_otp_verified_at',
  'delivery_code_verified_at',
  'delivery_code_required',
  'cancelled_by',
  'cancellation_stage',
  'cancellation_refund_amount',
  'created_at',
  'paid_at',
  'razorpay_order_id',
  'razorpay_payment_id',
  'manual_dispatch',
  'manual_dispatch_note',
  'accepted_at',
  'food_ready_at',
  'rider_started_at',
  'batch_id',
  'batch_index',
  'delivery_override_at',
  'delivery_override_reason',
  'delivery_override_by',
  'idempotency_key',
  'cancel_reason',
  'restaurant_arrived_at',
  'restaurant_arrival_lat',
  'restaurant_arrival_lng',
  'batching_suppressed_at',
].join(', ');

export async function getOrder(orderId: string): Promise<OrderRow> {
  const { data, error } = await supabase
    .from('orders')
    .select(ORDER_COLUMNS)
    .eq('id', orderId)
    .single();
  if (error || !data) {
    throw new Error(`[e2e] Failed to read order ${orderId}: ${error?.message ?? 'no row'}`);
  }
  return data as unknown as OrderRow;
}

export async function deleteOrder(orderId: string): Promise<void> {
  const { data: cuCases } = await supabase
    .from('customer_unavailable_cases')
    .select('evidence_object_path')
    .eq('order_id', orderId);
  const evidencePaths = (cuCases ?? [])
    .map((row) => row.evidence_object_path as string | null)
    .filter((path): path is string => Boolean(path));
  if (evidencePaths.length > 0) {
    await supabase.storage.from(CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET).remove(evidencePaths);
  }
  const { data: returnRows } = await supabase
    .from('order_returns')
    .select('id')
    .eq('order_id', orderId);
  const returnIds = (returnRows ?? []).map((row) => row.id as string);
  if (returnIds.length > 0) {
    await deleteLedgerAllocationsForReturns(returnIds);
  }
  await supabase.from('order_items').delete().eq('order_id', orderId);
  await supabase.from('orders').delete().eq('id', orderId);
}

export async function deleteCustomerByPhones(phones: string[]): Promise<void> {
  if (phones.length === 0) return;
  await supabase.from('customers').delete().in('phone', phones);
}

export async function deleteRiderSettlements(riderId: string): Promise<void> {
  await deleteLedgerRowsForRider(riderId);
  await supabase.from('rider_settlements').delete().eq('rider_id', riderId);
}

/** A batch row cannot outlive its member orders; delete before the rider. */
export async function deleteRiderBatches(riderId: string): Promise<void> {
  await supabase.from('batches').delete().eq('rider_id', riderId);
}

export async function deleteRider(riderId: string): Promise<void> {
  await supabase.from('riders').delete().eq('id', riderId);
}

/** Safety net for tests that fail before registering a newly created order id. */
export async function deleteOrdersByPhones(phones: string[]): Promise<void> {
  if (phones.length === 0) return;
  const { data, error } = await supabase
    .from('orders')
    .select('id')
    .in('customer_phone', phones);
  if (error) throw new Error(`[e2e] Failed to look up orders by phone: ${error.message}`);
  for (const row of data ?? []) {
    await deleteOrder(row.id as string);
  }
}

export interface SeedOrderInput {
  customerName: string;
  phone: string;
  orderStatus: string;
  paymentMethod?: 'cod' | 'online';
  paymentStatus?: string;
  totalAmount?: number;
  deliveryFee?: number;
  distanceKm?: number;
  durationSeconds?: number | null;
  lat?: number | null;
  lng?: number | null;
  riderId?: string | null;
  riderEarning?: number | null;
  paidAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
  pickupOtpVerifiedAt?: string | null;
  razorpayPaymentId?: string | null;
  razorpayOrderId?: string | null;
  cancellationStage?: number | null;
  cancellationRefundAmount?: number | null;
  deliveryCodeRequired?: boolean;
  /** Mint a real 4-digit handover code (hash + sealed copy) after insert. */
  withDeliveryCode?: boolean;
  items?: Array<{ id: string; name: string; price: number; quantity: number }>;
}

/** Insert an order with explicit state for owner/rider journey fixtures. */
export async function seedOrder(input: SeedOrderInput): Promise<string> {
  const restaurantId = await resolveRestaurantId();
  const nowIso = new Date().toISOString();
  const payload: Record<string, unknown> = {
    restaurant_id: restaurantId,
    customer_name: input.customerName,
    customer_phone: input.phone,
    delivery_address: '21 E2E Test Street, Test City',
    items: input.items ?? [
      { id: 'e2e-probe', name: 'E2E Probe Dish', price: 200, quantity: 1 },
    ],
    total_amount: input.totalAmount ?? 240,
    delivery_fee: input.deliveryFee ?? 40,
    discount_amount: 0,
    tax_amount: 0,
    distance_km: input.distanceKm ?? 3,
    duration_seconds: input.durationSeconds ?? null,
    lat: input.lat ?? null,
    lng: input.lng ?? null,
    payment_method: input.paymentMethod ?? 'cod',
    payment_status: input.paymentStatus ?? 'pending',
    order_status: input.orderStatus,
    rider_id: input.riderId ?? null,
    rider_earning: input.riderEarning ?? null,
    delivery_code_required: input.withDeliveryCode ? false : (input.deliveryCodeRequired ?? false),
    created_at: input.createdAt ?? nowIso,
    updated_at: input.updatedAt ?? nowIso,
  };
  if (input.paidAt !== undefined) payload.paid_at = input.paidAt;
  if (input.pickupOtpVerifiedAt !== undefined) {
    payload.pickup_otp_verified_at = input.pickupOtpVerifiedAt;
  }
  if (input.razorpayPaymentId !== undefined) {
    payload.razorpay_payment_id = input.razorpayPaymentId;
  }
  if (input.razorpayOrderId !== undefined) {
    payload.razorpay_order_id = input.razorpayOrderId;
  }
  if (input.cancellationStage !== undefined) {
    payload.cancellation_stage = input.cancellationStage;
  }
  if (input.cancellationRefundAmount !== undefined) {
    payload.cancellation_refund_amount = input.cancellationRefundAmount;
  }
  const { data, error } = await supabase
    .from('orders')
    .insert(payload)
    .select('id')
    .single();
  if (error || !data) {
    throw new Error(`[e2e] Failed to seed order: ${error?.message ?? 'no row'}`);
  }
  const orderId = data.id as string;
  if (input.withDeliveryCode) {
    const bundle = buildDeliveryCode(orderId);
    const { error: codeError } = await supabase
      .from('orders')
      .update({
        delivery_code_hash: bundle.hash,
        delivery_code_encrypted: bundle.encrypted,
        delivery_code_required: input.deliveryCodeRequired ?? true,
      })
      .eq('id', orderId);
    if (codeError) {
      throw new Error(`[e2e] Failed to seed delivery code: ${codeError.message}`);
    }
  }
  return orderId;
}

/** Mint and insert an active 4-digit pickup code row for a seeded ready order. */
export async function seedPickupCode(orderId: string): Promise<string> {
  const restaurantId = await resolveRestaurantId();
  const code = generateOtpCode(4);
  const { error } = await supabase.from('order_pickup_codes').upsert(
    {
      order_id: orderId,
      restaurant_id: restaurantId,
      code_hash: hashPickupOtp(code, orderId),
      code_enc: encryptPickupOtp(code),
    },
    { onConflict: 'order_id' },
  );
  if (error) {
    throw new Error(`[e2e] Failed to seed pickup code: ${error.message}`);
  }
  return code;
}

export interface PayoutConfig {
  flatUpTo2Km: number;
  perKmAbove2: number;
}

const DEFAULT_PAYOUT: PayoutConfig = { flatUpTo2Km: 20, perKmAbove2: 12 };

function isValidWholeRupee(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= 1000;
}

/** Read the live payout config row; malformed values fall back to defaults. */
export async function readPayoutConfig(): Promise<PayoutConfig> {
  const { data, error } = await supabase
    .from('app_settings')
    .select('rider_base_flat_upto_2_km, rider_base_per_km_above_2')
    .eq('id', 'global')
    .maybeSingle();
  if (error || !data) return DEFAULT_PAYOUT;
  const row = data as Record<string, unknown>;
  const config: PayoutConfig = {
    flatUpTo2Km: Number(row.rider_base_flat_upto_2_km ?? DEFAULT_PAYOUT.flatUpTo2Km),
    perKmAbove2: Number(row.rider_base_per_km_above_2 ?? DEFAULT_PAYOUT.perKmAbove2),
  };
  const valid =
    isValidWholeRupee(config.flatUpTo2Km) &&
    isValidWholeRupee(config.perKmAbove2) &&
    config.perKmAbove2 * 2 >= config.flatUpTo2Km;
  return valid ? config : DEFAULT_PAYOUT;
}

/** Independent oracle for the documented unified delivery payout rule. */
export function expectedRiderPayout(distanceKm: number, config: PayoutConfig): number {
  if (distanceKm <= 2) return config.flatUpTo2Km;
  return Math.round(distanceKm * config.perKmAbove2);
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
  const { error: batchError } = await supabase.from('batches').insert({
    id: batchId,
    rider_id: input.riderId,
    order_ids: [input.orderAId, input.orderBId],
    stop_order: stopOrder,
    trip_distance_km: input.tripKm ?? 2.8,
    trip_dead_miles: 0,
    created_by: input.createdBy ?? 'e2e-test',
  });
  if (batchError) throw new Error(`[e2e] Failed to seed batch: ${batchError.message}`);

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
    const { error } = await supabase.from('orders').update(patch).eq('id', orderId);
    if (error) throw new Error(`[e2e] Failed to attach order ${orderId} to batch: ${error.message}`);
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
    await supabase.from('orders').update({ batch_id: null, batch_index: null }).eq('batch_id', batchId);
    await supabase.from('batches').delete().eq('id', batchId);
    throw error;
  }
  return batchId;
}

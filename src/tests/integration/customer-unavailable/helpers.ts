import { CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET, evidenceObjectPath } from '@/lib/customerUnavailable';
import {
  deleteOrder,
  seedBatch,
  supabaseAdmin,
} from '../support/db';

export const CU_BUCKET = CUSTOMER_UNAVAILABLE_EVIDENCE_BUCKET;

export const PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
  0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
]);

export function pastIso(minutes: number): string {
  return new Date(Date.now() - minutes * 60_000).toISOString();
}

export function futureIso(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

export function pngFile(name = 'call-history.png'): File {
  return new File([PNG_BYTES], name, { type: 'image/png' });
}

export function evidenceForm(
  token: string,
  orderId: string,
  riderId: string,
  file: File = pngFile(),
): FormData {
  const form = new FormData();
  form.set('sessionToken', token);
  form.set('orderId', orderId);
  form.set('riderId', riderId);
  form.set('file', file);
  return form;
}

export async function patchOrder(orderId: string, patch: Record<string, unknown>): Promise<void> {
  const { error } = await supabaseAdmin.from('orders').update(patch).eq('id', orderId);
  if (error) throw new Error(`[integration] patch order ${orderId}: ${error.message}`);
}

export async function patchRider(
  riderId: string,
  patch: Record<string, unknown>,
): Promise<void> {
  const { error } = await supabaseAdmin.from('riders').update(patch).eq('id', riderId);
  if (error) throw new Error(`[integration] patch rider ${riderId}: ${error.message}`);
}

export async function setRiderAt(
  riderId: string,
  lat: number,
  lng: number,
  agoSeconds = 0,
): Promise<void> {
  await patchRider(riderId, {
    current_location: { lat, lng },
    location_updated_at: new Date(Date.now() - agoSeconds * 1000).toISOString(),
    is_online: true,
  });
}

/** Shift a customer-unavailable case into the past while preserving the 7m window constraint. */
export async function elapseWait(orderId: string, pastMinutes = 8): Promise<{
  waitStartedAt: string;
  waitExpiresAt: string;
}> {
  const waitStartedAt = new Date(Date.now() - pastMinutes * 60_000);
  const waitExpiresAt = new Date(waitStartedAt.getTime() + 7 * 60_000);
  const { error } = await supabaseAdmin
    .from('customer_unavailable_cases')
    .update({
      wait_started_at: waitStartedAt.toISOString(),
      wait_expires_at: waitExpiresAt.toISOString(),
      updated_at: new Date().toISOString(),
    })
    .eq('order_id', orderId);
  if (error) throw new Error(`[integration] elapse wait ${orderId}: ${error.message}`);
  return {
    waitStartedAt: waitStartedAt.toISOString(),
    waitExpiresAt: waitExpiresAt.toISOString(),
  };
}

export async function getCaseByOrder(orderId: string): Promise<{
  id: string;
  order_id: string;
  rider_id: string;
  status: string;
  outcome: string | null;
  wait_started_at: string;
  wait_expires_at: string;
  declared_at: string | null;
  resolved_at: string | null;
  evidence_object_path: string | null;
  evidence_content_type: string | null;
  evidence_size: number | null;
  evidence_uploaded_at: string | null;
  evidence_uploaded_by: string | null;
  evidence_purged_at: string | null;
  dispute_status: string;
  dispute_opened_at: string | null;
  dispute_closed_at: string | null;
  refund_amount: number | null;
  return_id: string | null;
} | null> {
  const { data, error } = await supabaseAdmin
    .from('customer_unavailable_cases')
    .select('*')
    .eq('order_id', orderId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read case ${orderId}: ${error.message}`);
  return (data as Record<string, unknown> as never) ?? null;
}

export async function getAttempts(orderId: string) {
  const { data, error } = await supabaseAdmin
    .from('customer_unavailable_call_attempts')
    .select('id, order_id, rider_id, sequence, attempted_at')
    .eq('order_id', orderId)
    .order('sequence', { ascending: true });
  if (error) throw new Error(`[integration] read attempts ${orderId}: ${error.message}`);
  return data ?? [];
}

export async function getOutboxAlert(orderId: string): Promise<{
  id: string;
  order_id: string;
  event_type: string;
  status: string;
  attempts: number;
  provider_message_id: string | null;
  last_error: string | null;
  sent_at: string | null;
  next_attempt_at: string | null;
} | null> {
  const { data, error } = await supabaseAdmin
    .from('whatsapp_outbox')
    .select('id, order_id, event_type, status, attempts, provider_message_id, last_error, sent_at, next_attempt_at')
    .eq('order_id', orderId)
    .eq('event_type', 'customer_unavailable_alert')
    .maybeSingle();
  if (error) throw new Error(`[integration] read alert outbox ${orderId}: ${error.message}`);
  return (data as unknown as never) ?? null;
}

export async function getReturnRow(orderId: string): Promise<{
  id: string;
  order_id: string;
  rider_id: string;
  batch_id: string | null;
  status: string;
  return_leg_earning: number;
  created_at: string;
  confirmed_by: string | null;
  confirmed_at: string | null;
  handed_back_at: string | null;
} | null> {
  const { data, error } = await supabaseAdmin
    .from('order_returns')
    .select('*')
    .eq('order_id', orderId)
    .maybeSingle();
  if (error) throw new Error(`[integration] read return ${orderId}: ${error.message}`);
  return (data as unknown as never) ?? null;
}

export async function storageObjectInfo(path: string): Promise<{
  exists: boolean;
  bytes: Uint8Array | null;
}> {
  const { data, error } = await supabaseAdmin.storage
    .from(CU_BUCKET)
    .download(path, {}, { cache: 'no-store' });
  if (error || !data) return { exists: false, bytes: null };
  const buffer = await data.arrayBuffer();
  return { exists: true, bytes: new Uint8Array(buffer) };
}

export async function listStorageFolder(folder: string): Promise<string[]> {
  const { data, error } = await supabaseAdmin.storage.from(CU_BUCKET).list(folder);
  if (error) throw new Error(`[integration] list storage folder ${folder}: ${error.message}`);
  return (data ?? []).map((o) => o.name);
}

export async function removeStorageObjectsForOrders(orderIds: string[]): Promise<void> {
  if (orderIds.length === 0) return;
  const { data } = await supabaseAdmin
    .from('customer_unavailable_cases')
    .select('order_id, id, evidence_object_path, evidence_content_type')
    .in('order_id', orderIds);
  const paths: string[] = [];
  for (const row of (data ?? []) as Array<{
    order_id: string;
    id: string;
    evidence_object_path: string | null;
    evidence_content_type: string | null;
  }>) {
    if (row.evidence_object_path) paths.push(row.evidence_object_path);
    const ext = row.evidence_content_type === 'image/png' ? 'png' : 'jpg';
    paths.push(evidenceObjectPath(row.order_id, row.id, ext));
  }
  if (paths.length > 0) {
    await supabaseAdmin.storage.from(CU_BUCKET).remove(Array.from(new Set(paths)));
  }
}

export async function deleteBatchAndOrders(
  orderIds: string[],
  batchIds: string[],
  riderIds: string[],
  phones: string[],
  deleteCustomerByPhones: (phones: string[]) => Promise<void>,
  deleteRider: (id: string) => Promise<void>,
): Promise<void> {
  await removeStorageObjectsForOrders(orderIds);
  if (orderIds.length > 0) {
    const { data: rows } = await supabaseAdmin
      .from('orders')
      .select('id, batch_id')
      .in('id', orderIds);
    for (const row of (rows ?? []) as Array<{ id: string; batch_id: string | null }>) {
      if (row.batch_id && !batchIds.includes(row.batch_id)) batchIds.push(row.batch_id);
    }
    await supabaseAdmin
      .from('orders')
      .update({ batch_id: null, batch_index: null })
      .in('id', orderIds);
  }
  if (batchIds.length > 0) {
    await supabaseAdmin.from('batches').delete().in('id', batchIds);
    batchIds.length = 0;
  }
  for (const id of orderIds.splice(0)) {
    await deleteOrder(id);
  }
  for (const phone of phones.splice(0)) {
    await deleteCustomerByPhones([phone]);
  }
  for (const riderId of riderIds.splice(0)) {
    await deleteRider(riderId);
  }
}

export async function seedCuBatchPair(input: {
  riderId: string;
  riderPhone: string;
  stop1Id: string;
  stop2Id: string;
}): Promise<string> {
  return seedBatch({
    orderAId: input.stop1Id,
    orderBId: input.stop2Id,
    riderId: input.riderId,
    riderPhone: input.riderPhone,
    earningA: 40,
    earningB: 40,
    basePayA: 40,
    returnPayA: 0,
    basePayB: 40,
    returnPayB: 0,
  });
}

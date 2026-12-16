import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { deleteWebhookEvents, supabaseAdmin, uniqueSuffix } from '../support/db';

const createdEventIds: string[] = [];

async function claim(
  eventId: string,
  eventType = 'payment.captured'
): Promise<string> {
  const { data, error } = await supabaseAdmin.rpc('claim_webhook_event', {
    p_event_id: eventId,
    p_event_type: eventType,
    p_payload: { test: true },
  });
  if (error) throw new Error(`[integration] claim_webhook_event: ${error.message}`);
  return data as string;
}

async function finalize(
  eventId: string,
  status: 'processed' | 'failed',
  lastError?: string
): Promise<boolean> {
  const { data, error } = await supabaseAdmin.rpc('finalize_webhook_event', {
    p_event_id: eventId,
    p_status: status,
    ...(lastError !== undefined ? { p_last_error: lastError } : {}),
  });
  if (error) throw new Error(`[integration] finalize_webhook_event: ${error.message}`);
  return data as boolean;
}

async function ledgerRow(eventId: string) {
  const { data, error } = await supabaseAdmin
    .from('webhook_events')
    .select('status, attempts, last_error, processed_at')
    .eq('event_id', eventId)
    .single();
  if (error) throw new Error(`[integration] webhook_events read: ${error.message}`);
  return data as {
    status: string;
    attempts: number;
    last_error: string | null;
    processed_at: string | null;
  };
}

describe('webhook ledger lifecycle against the real DB', () => {
  afterEach(async () => {
    const ids = createdEventIds.splice(0);
    await deleteWebhookEvents(ids);
    if (ids.length > 0) {
      const { count } = await supabaseAdmin
        .from('webhook_events')
        .select('event_id', { count: 'exact', head: true })
        .in('event_id', ids);
      expect(count ?? 0).toBe(0);
    }
  });

  afterAll(async () => {
    await deleteWebhookEvents(createdEventIds);
  });

  it('walks claim -> in_flight -> reclaim on timeout -> processed -> duplicate', async () => {
    const eventId = `evt_it_lifecycle_${uniqueSuffix()}`;
    createdEventIds.push(eventId);

    expect(await claim(eventId)).toBe('claimed');
    expect(await claim(eventId)).toBe('in_flight');

    const staleUpdatedAt = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    const { error: staleError } = await supabaseAdmin
      .from('webhook_events')
      .update({ updated_at: staleUpdatedAt })
      .eq('event_id', eventId);
    expect(staleError).toBeNull();

    expect(await claim(eventId)).toBe('reclaim');
    expect(await finalize(eventId, 'processed')).toBe(true);
    expect(await claim(eventId)).toBe('duplicate');

    const row = await ledgerRow(eventId);
    expect(row.status).toBe('processed');
    expect(Number(row.attempts)).toBe(2);
    expect(row.processed_at).toBeTruthy();
  });

  it('reclaims a failed event, increments attempts, and keeps the processed ack note', async () => {
    const eventId = `evt_it_reclaim_${uniqueSuffix()}`;
    createdEventIds.push(eventId);

    expect(await claim(eventId)).toBe('claimed');
    expect(await finalize(eventId, 'failed', 'transient 500')).toBe(true);
    expect(await ledgerRow(eventId)).toMatchObject({
      status: 'failed',
      attempts: 1,
      last_error: 'transient 500',
    });

    expect(await claim(eventId)).toBe('reclaim');
    const processingRow = await ledgerRow(eventId);
    expect(processingRow.status).toBe('processing');
    expect(Number(processingRow.attempts)).toBe(2);
    expect(processingRow.last_error).toBeNull();

    const note = 'payment.failed: no order for razorpay_order_id=rzp_orphan';
    expect(await finalize(eventId, 'processed', note)).toBe(true);
    expect(await ledgerRow(eventId)).toMatchObject({
      status: 'processed',
      attempts: 2,
      last_error: note,
    });
  });
});

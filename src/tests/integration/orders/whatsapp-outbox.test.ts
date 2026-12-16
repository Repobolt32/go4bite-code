import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  deleteCustomerByPhones,
  deleteOrder,
  seedOrder,
  supabaseAdmin,
  uniquePhone,
  uniqueSuffix,
  type SeedOrderInput,
} from '../support/db';

const TAG = `IT-OUTBOX-${uniqueSuffix()}`;
const createdOrderIds: string[] = [];
const phones: string[] = [];

async function seedOutboxOrder(overrides: Partial<SeedOrderInput> = {}): Promise<string> {
  const phone = uniquePhone('80');
  phones.push(phone);
  const id = await seedOrder({
    customerName: `${TAG}-CUSTOMER`,
    phone,
    orderStatus: 'confirmed',
    paymentMethod: 'cod',
    paymentStatus: 'pending',
    totalAmount: 240,
    deliveryFee: 40,
    ...overrides,
  });
  createdOrderIds.push(id);
  return id;
}

async function outboxRows(orderId: string) {
  const { data, error } = await supabaseAdmin
    .from('whatsapp_outbox')
    .select('event_type, status, attempts, sent_at')
    .eq('order_id', orderId);
  if (error) throw new Error(`[integration] whatsapp_outbox read: ${error.message}`);
  return data ?? [];
}

describe('WhatsApp confirmation outbox trigger against the real DB', () => {
  afterEach(async () => {
    for (const id of createdOrderIds.splice(0)) {
      await deleteOrder(id);
    }
    for (const phone of phones.splice(0)) {
      await deleteCustomerByPhones([phone]);
    }
  });

  afterAll(async () => {
    for (const id of createdOrderIds) await deleteOrder(id);
  });

  it('enqueues one pending confirmation for a consenting confirmed COD order and dedupes status updates', async () => {
    const orderId = await seedOutboxOrder({ whatsappOptIn: true });

    const rows = await outboxRows(orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      event_type: 'order_confirmation',
      status: 'pending',
      attempts: 0,
      sent_at: null,
    });

    const { error: prepError } = await supabaseAdmin
      .from('orders')
      .update({ order_status: 'preparing' })
      .eq('id', orderId);
    expect(prepError).toBeNull();

    const { error: outError } = await supabaseAdmin
      .from('orders')
      .update({
        order_status: 'out_for_delivery',
        pickup_otp_verified_at: new Date().toISOString(),
      })
      .eq('id', orderId);
    expect(outError).toBeNull();

    expect(await outboxRows(orderId)).toHaveLength(1);
  });

  it('does not enqueue for non-consenting or cancelled orders', async () => {
    const noConsent = await seedOutboxOrder({ whatsappOptIn: false });
    const cancelled = await seedOutboxOrder({
      whatsappOptIn: true,
      orderStatus: 'cancelled',
    });

    expect(await outboxRows(noConsent)).toHaveLength(0);
    expect(await outboxRows(cancelled)).toHaveLength(0);
  });
});

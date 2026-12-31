import { describe, it, expect } from 'vitest';
import {
  alertStateFor,
  customerUnavailableRefusalMessage,
  evidenceObjectPath,
  CUSTOMER_UNAVAILABLE_WAIT_MS,
  CUSTOMER_UNAVAILABLE_RETENTION_DAYS,
} from '@/lib/customerUnavailable';

describe('customerUnavailable shared rules (#237-#241)', () => {
  it('uses a 7-minute wait and 7-day retention', () => {
    expect(CUSTOMER_UNAVAILABLE_WAIT_MS).toBe(7 * 60_000);
    expect(CUSTOMER_UNAVAILABLE_RETENTION_DAYS).toBe(7);
  });

  it('maps outbox statuses to sent/queued/not_sent without claiming unconfirmed receipt', () => {
    expect(alertStateFor('sent')).toBe('sent');
    expect(alertStateFor('pending')).toBe('queued');
    expect(alertStateFor('sending')).toBe('queued');
    expect(alertStateFor('failed')).toBe('not_sent');
    expect(alertStateFor('skipped')).toBe('not_sent');
    expect(alertStateFor(null)).toBe('not_sent');
  });

  it('keys evidence by order and case under the dedicated prefix', () => {
    expect(evidenceObjectPath('order-1', 'case-2', 'png')).toBe(
      'customer-unavailable/order-1/case-2/evidence.png',
    );
    expect(evidenceObjectPath('order-1', 'case-2', 'png', 'tok-1')).toBe(
      'customer-unavailable/order-1/case-2/evidence-tok-1.png',
    );
  });

  it.each([
    ['not_assigned', /not your order/i],
    ['stale_location', /stale/i],
    ['outside_tolerance', /not at the customer location/i],
    ['arrival_required', /record arrival/i],
    ['attempt_required', /one call attempt/i],
    ['wait_not_elapsed', /7-minute wait/i],
    ['attempts_required', /two call attempts/i],
    ['evidence_required', /screenshot/i],
    ['stop_1_active', /stop 1/i],
    ['dispute_not_open', /no open dispute/i],
    [null, /could not be completed/i],
  ])('maps refusal %s to a human message', (reason, pattern) => {
    expect(customerUnavailableRefusalMessage(reason)).toMatch(pattern);
  });
});

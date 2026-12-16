import { createHmac } from 'node:crypto';

/**
 * Razorpay signs the raw request body with HMAC-SHA256 (hex) using the
 * restaurant webhook secret. Fixtures share this signer so route tests exercise
 * the real verification path without touching the provider.
 */
export function signWebhookBody(rawBody: string, secret: string): string {
  return createHmac('sha256', secret).update(rawBody).digest('hex');
}

export function signedWebhookHeaders(
  rawBody: string,
  secret: string,
  eventId: string
): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-razorpay-signature': signWebhookBody(rawBody, secret),
    'x-razorpay-event-id': eventId,
  };
}

export function unsignedWebhookHeaders(eventId: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-razorpay-event-id': eventId,
  };
}

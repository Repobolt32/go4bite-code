// Same-tab broadcast of the canonical app_settings.delivery_enabled toggle.
// The admin layout owns the new-order bell while the orders dashboard owns a
// second online toggle; both must agree immediately, not on the next poll.
const DELIVERY_STATUS_EVENT = 'resto:delivery-status-change';

export function emitDeliveryStatus(enabled: boolean): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<boolean>(DELIVERY_STATUS_EVENT, { detail: enabled }));
}

export function subscribeDeliveryStatus(listener: (enabled: boolean) => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const handler = (event: Event) => {
    const enabled = (event as CustomEvent<boolean>).detail;
    if (typeof enabled === 'boolean') listener(enabled);
  };
  window.addEventListener(DELIVERY_STATUS_EVENT, handler);
  return () => window.removeEventListener(DELIVERY_STATUS_EVENT, handler);
}

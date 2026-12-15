# Remaining issues — primary-source solutions (#109, #110, #113)

Date: 2026-12-13
Scope: refund reconciliation (#109), rider bell latency (#110), ratings aggregation (#113).
Method: read-only repo inspection plus primary-source documentation (Razorpay, Next.js/Vercel, Firebase/FCM, Capacitor, Uber/Zomato/DoorDash/Google, PostgreSQL/PostgREST/Supabase). No code, config, migration, issue, or DB was changed in this pass.

Rule: every checkable claim carries a source (URL + short title). Anything plan-, environment-, or live-data-specific that I could not check is tagged `[unverified]`. This document builds on `docs/research/2026-12-13-owner-report-item-solutions.md`; it does not repeat that note's options, it pins the exact APIs and the concrete fix each implementation agent should follow.

---

## 1. Refunds (#109)

### 1.1 Current repo behavior

**Provider-confirmed path (correct; keep it).**
- `src/lib/refundExecution.ts` → `executeRefund` only closes an order when the Razorpay refund receipt has `status === 'processed'` (lines 157–165). A `pending` receipt leaves `payment_status = 'refund_processing'`. On success it writes `refunded_amount = (alreadyRefundedPaise + refundAmount) / 100` (lines 167–174).
- A thrown `refund()` re-fetches the payment and compares the **new** `amount_refunded` delta before writing anything (lines 185–253).
- `src/lib/webhookHandlers.ts` → `processRazorpayEvent` routes `refund.created`, `refund.processed`, `refund.failed` (lines 66–75). `handleRefundEvent`:
  - `refund.processed` re-fetches the payment's lifetime `amount_refunded` and compares it against `resolveStageRefundAmountPaise` before closing (lines 438–496). A partial refund stays `requires_refund` (lines 505–528).
  - `refund.failed` flags `requires_refund`, never reverts to paid (lines 531–548).
  - `refund.created` moves `paid`/`requires_refund` → `refund_processing` (lines 550–565).
- `src/lib/refundAmount.ts` → `resolveStageRefundAmountPaise` is the single entitlement resolver: full residual when nothing is stored, `0` means explicit zero, otherwise min(captured residual, entitlement minus already-refunded); stages 1–3 subtract the provider fee, COD never does.

**The manual/COD gap (the defect).**
- `src/app/actions/orderActions.ts` → `updateRefundStatus` (lines 1498–1597). The `if (status === 'refunded')` block delegates online payments to `initiateRefund` (which calls `executeRefund`), but for COD it only sets `refund_status` (lines 1549–1572). It **never writes `refunded_amount`**, and its `select` (line 1509) does not even read `cancellation_refund_amount`. This is the source of `order_status='cancelled', refund_status='refunded', refunded_amount IS NULL` rows.

**Recovery.**
- `src/lib/refundRecovery.ts` → `runRefundRecovery` re-reads `amount_refunded`, closes only when the provider has met the entitlement, and auto-refunds stale `requires_refund` cancelled/undelivered orders after a 30-minute grace.
- `vercel.json` schedules `/api/cron/recover-refunds` at `0 0 * * *` (once per day, 00:00 UTC). `src/app/api/cron/recover-refunds/route.ts` wraps it in a secret-guarded route + cron heartbeat.

### 1.2 Official guidance

**Refund lifecycle and statuses.**
- A refund returns all or part of a captured payment to the original payment method. Types are **Normal**, **Instant**, and **Batch**; states are **`pending`**, **`processed`**, **`failed`** ([Razorpay — Refunds](https://razorpay.com/docs/payments/refunds/)).
- `status` semantics: `pending` = Razorpay is attempting to process; `processed` = the final state; `failed` = e.g. a normal refund on a payment older than 6 months, or an Instant Refund blocked by the customer's bank ([Razorpay — Refunds Entity](https://razorpay.com/docs/api/refunds/entity)).
- Normal refunds take **5–7 working days**; the refund entity's `speed_processed: "normal"` carries that note ([Razorpay — Refunds Entity](https://razorpay.com/docs/api/refunds/entity)). This is why a `pending` receipt is not a close signal.
- Money is always returned to the source instrument; Razorpay only does source refunds ([Razorpay — Refunds](https://razorpay.com/docs/payments/refunds/)).

**Refund webhook events and payload fields.**
- Events: `refund.created`, `refund.processed`, `refund.failed`, `refund.speed_changed` ([Razorpay — Refunds Webhook Events](https://razorpay.com/docs/webhooks/refunds/)).
- `payload.refund.entity` fields: `id`, `entity`, `amount` (paise), `currency`, `payment_id`, `notes`, `receipt`, `acquirer_data.arn`, `created_at`, `batch_id`, `status`, `speed_processed`, `speed_requested` ([Razorpay — Refunds Webhook Events](https://razorpay.com/docs/webhooks/refunds/); [Razorpay — Refunds Entity](https://razorpay.com/docs/api/refunds/entity)).
- `payload.payment.entity` is included in the same event and carries the authoritative totals: `amount`, `amount_refunded`, `refund_status` (`partial`/`full`), `fee`, `tax`, `captured`, `order_id` ([Razorpay — Refunds Webhook Events](https://razorpay.com/docs/webhooks/refunds/)).
- Auto-refunds (Razorpay-initiated for uncaptured payments) also fire these events; distinguish them by `payload.payment.entity.captured === false` ([Razorpay — Refunds Webhook Events](https://razorpay.com/docs/webhooks/refunds/)).
- The existing handler already reads `amount_refunded` and `fee` from `payments.fetch`, so the payload fields above are available either way; the event itself is the trigger, the fetch is the truth.

**Webhook delivery contract.**
- Non-2xx counts as failure. Razorpay retries with exponential backoff for **24 hours**, then disables the webhook (alert email). Delivery is near-real-time and asynchronous; for business-critical sync use, poll the API as well ([Razorpay — Webhooks Best Practices](https://razorpay.com/docs/webhooks/best-practices/)).
- Duplicate events are expected; dedupe is required (the repo's `webhook_events` ledger already does this). Respond 2xx only after consuming the event ([Razorpay — Webhooks Best Practices](https://razorpay.com/docs/webhooks/best-practices/)).

**Manual/COD refunds.**
- Razorpay's Refunds API refunds a **captured online payment** to its source instrument. Cash-on-delivery money never went through the gateway, so there is no `payments.refund` to call; COD refunds are manual payouts (RazorpayX Payout Links or a bank transfer) ([Razorpay — What is Cash on Delivery](https://razorpay.com/learn/business-banking/what-is-cash-on-delivery); [Razorpay — COD refund process](https://razorpay.com/learn/business-banking/cash-on-delivery-isnt-the-problem-your-refund-process-is)).
- Consequence: for a COD refund, **the merchant's own ledger is the only record of money moved**. The app must write the amount itself; there is no provider callback that will ever fill it in.

**One-line rule to encode:** online `refunded_amount` comes from provider `amount_refunded`; offline `refunded_amount` comes from an explicit owner-entered amount. Never mix the two.

**Sweep frequency and `after()`.**
- Vercel cron: **Hobby** = minimum interval once per day (an hourly expression fails deployment); **Pro/Enterprise** = minimum once per minute ([Vercel — Cron Jobs Usage & Pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing)). The repo's daily schedules are Hobby-compatible; `0 * * * *` is not.
- Vercel Function max duration: **Hobby 300 s**, **Pro/Enterprise 300 s default, 800 s max** ([Vercel — Functions Limits](https://vercel.com/docs/functions/limitations)).
- Next.js `after` is available and stable since **v15.1.0**; it runs work after the response via `waitUntil`, for the platform's configured max duration ([Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after); installed package is `next@16.4.6` and the repo already imports `after` from `next/server` in `src/app/actions/orderActions.ts` lines 4 and 51). `after` is bounded by the invocation, not a durable queue.
- Which plan this project is on, and whether the live endpoint is subscribed to the four refund events, are not visible in the repo `[unverified]`.

### 1.3 Recommended fix

**P0 — configuration (no deploy):** in the Razorpay Dashboard, subscribe the existing webhook endpoint to `refund.created`, `refund.processed`, `refund.failed`, `refund.speed_changed`. The handler and ledger already exist. Then confirm the next test refund writes `refund.*` rows to `webhook_events`.

**P1 — write the manual amount (money change, approval required):** extend `updateRefundStatus(orderId, status, amount?)` so the COD/non-provider branch writes:
```ts
// order select must also read cancellation_refund_amount
const refundRupees =
  Number.isFinite(amount) && (amount as number) > 0
    ? (amount as number)
    : Number(order.cancellation_refund_amount ?? 0);

if (refundRupees <= 0) {
  return { success: false, error: 'Refund amount is required for a manual refund.' };
}

await supabaseAdmin
  .from('orders')
  .update({
    refund_status: 'refunded',
    refunded_amount: refundRupees,
    // payment_status intentionally untouched for COD: it tracks provider capture
  })
  .eq('id', orderId)
  .eq('order_status', 'cancelled');
```
Do **not** write `refunded_amount` for online payments here; `executeRefund`/the webhook already own that from provider truth. For auditability add optional `refund_method TEXT` and `refund_reference TEXT` columns in an additive, restaurant-neutral migration (a UTR / payout link id / "cash handed to customer" note). That is the offline equivalent of `acquirer_data.arn`.

**P2 — reconcile, don't guess:** add a read-only reconciler (cron or admin action) that, for online orders in `refunded`/`refund_processing`/`requires_refund` with a `razorpay_payment_id`, fetches the payment and compares `orders.refunded_amount` to `amount_refunded / 100`. Log drift; only the provider-confirmed closer writes the field. `razorpay.payments.fetchMultipleRefund(paymentId, { count, skip })` lists a payment's refunds if you need per-refund detail ([Razorpay Node SDK — Refund docs](https://github.com/razorpay/razorpay-node/blob/master/documents/refund.md)).

**P3 — sweep cadence:** a daily sweep is acceptable as a backstop **only because** the webhook is the primary closer. If the webhook is confirmed subscribed, raise resilience in this order:
1. Keep daily cron as-is (Hobby-compatible).
2. If the project is on Pro, move `recover-refunds` to `0 * * * *` (hourly) — one invocation/hour, reading only flagged rows ([Vercel — Cron Jobs Usage & Pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing)).
3. If staying on Hobby, do **not** use an hourly cron; either add an external scheduler that calls the same secret-guarded route, or enqueue refund work in **Supabase Queues** (`pgmq`, guaranteed delivery within a visibility window) and drain it from a worker ([Supabase — Queues](https://supabase.com/docs/guides/queues)).
4. Optionally call `after(async () => { await recheckRefund(orderId); })` immediately after a refund call for a fast same-invocation re-read. This is best-effort within `maxDuration`; it does not replace the webhook or the sweep ([Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after)).

**P4 — UI copy:** "Refund initiated — normal refunds take 5–7 working days" with the initiation timestamp, not an open-ended "processing" ([Razorpay — Refunds Entity](https://razorpay.com/docs/api/refunds/entity)).

### 1.4 Code-level API details

- Create refund: `razorpay.payments.refund(paymentId, { amount /* paise */, speed: 'normal' | 'optimum', receipt })` → `{ id, status, speed_processed, ... }`. Only `status === 'processed'` closes.
- Fetch payment: `razorpay.payments.fetch(paymentId)` → `{ amount, amount_refunded, fee, tax, refund_status, captured }`.
- Fetch one refund: `razorpay.payments.fetchRefund(paymentId, refundId)`; list: `razorpay.payments.fetchMultipleRefund(paymentId, { from, to, count, skip })` ([Razorpay Node SDK — Refund docs](https://github.com/razorpay/razorpay-node/blob/master/documents/refund.md)).
- Webhook ack: return 2xx only after the DB write succeeds; 5xx makes Razorpay retry ([Razorpay — Webhooks Best Practices](https://razorpay.com/docs/webhooks/best-practices/)).
- `after` usage (Server Function scope): `import { after } from 'next/server'; after(async () => { /* bounded by maxDuration */ });` ([Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after)).

### 1.5 Risks

- `refunded_amount` is a money field: requires approval and output + DB assertions, not mock-only tests (repo rule).
- Do not set `payment_status = 'refunded'` for COD; it means "provider captured", and COD never did.
- Do not let the manual action and the provider path both write `refunded_amount` for the same online order.
- Hourly cron on Hobby fails deployment, not just at runtime ([Vercel — Cron Jobs Usage & Pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing)).
- A webhook subscription change is live-config; verify it, don't assume it from the ledger's history.

### 1.6 What to verify

1. `select event_type, count(*) from webhook_events group by 1` — any `refund.*` after the subscription date?
2. `select count(*) from orders where order_status='cancelled' and refund_status='refunded' and refunded_amount is null`.
3. `select count(*) from orders where payment_status='refund_processing' and updated_at < now() - interval '24 hours'`.
4. Razorpay Dashboard → Webhooks: are the four refund events subscribed on the live endpoint?
5. Vercel plan (Hobby vs Pro) — determines whether hourly is even deployable `[unverified]`.
6. Whether `initiateRefund` can return success with a `pending` receipt (it can, by design); confirm the UI/action does not treat that as fully refunded.

---

## 2. Rider bell latency (#110)

### 2.1 Current repo behavior (one brief correction)

- `src/lib/riderPush.ts` → `notifyRidersOfOrder(orderId)` reads the order, loads all `push_subscriptions`, and fans out via `deliverToSubscription`.
- `sendNative` builds an FCM HTTP v1 message (lines 96–110):
  - `notification: { title, body }` — **present**.
  - `data: { orderId, route: '/rider/dashboard' }` — present.
  - `android: { priority: 'high', notification: { channel_id: 'default', tag: 'order-<id>' } }`.
  So the native payload is **notification + data**, not data-only. The brief's "data-only" is incorrect. This matters: the notification block is exactly what lets the system tray ring a killed/background app ([Firebase — Receive messages](https://firebase.google.com/docs/cloud-messaging/android/receive); [Firebase — Message types](https://firebase.google.com/docs/cloud-messaging/customize-messages/set-message-type)).
- Call sites are fire-and-forget:
  - `src/app/actions/ownerActions.ts` → `acceptOrder` line 181 and `markFoodReady` line 223: `void notifyRidersOfOrder(orderId).catch(...)`.
  - `src/app/actions/adminActions.ts` → line 303 (same pattern).
  An un-awaited promise is not tied to the response lifecycle, so a serverless invocation can be frozen/finished before the FCM fetches complete.
- `src/app/rider/dashboard/page.tsx` polls every **10 s** (`setInterval(..., 10000)`, lines 325–337) and skips when `document.visibilityState === 'hidden'`; on resume it refetches (lines 339–352).
- `src/hooks/usePushRegistration.ts` registers native tokens only when `NEXT_PUBLIC_NATIVE_PUSH_ENABLED === 'true'` (line 45); otherwise it returns before `PushNotifications.register()`. If that env is not set in the APK build, **no native token is ever saved** — a likely root cause of "no bell at all".
- The Capacitor Android plugin ships a `MessagingService extends FirebaseMessagingService` that forwards `onMessageReceived` to the WebView (`node_modules/@capacitor/push-notifications/android/src/main/java/com/capacitorjs/plugins/pushnotifications/MessagingService.java`). There is **no** custom service in `android/app/src/main`; the app relies on the plugin's default service.

### 2.2 Official guidance

**Post-response work: `after()` / `waitUntil`.**
- `after` schedules work after the response (or prerender) and is usable in Server Functions, Route Handlers, and Server Components. It is not a Request-time API and does not make a route dynamic ([Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after)).
- On serverless it is implemented with `waitUntil(promise)`, which extends the invocation until the promises settle ([Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after)).
- It runs for the platform's default/configured max duration. Vercel: Hobby 300 s, Pro/Enterprise 300 s default / 800 s max ([Vercel — Functions Limits](https://vercel.com/docs/functions/limitations)).
- It is **not durable**: if the platform kills the invocation at `maxDuration`, the work is lost. For guaranteed delivery use a queue. Supabase Queues is Postgres-native (`pgmq`) with guaranteed, exactly-once-within-visibility-window delivery ([Supabase — Queues](https://supabase.com/docs/guides/queues)).

**FCM priority and delivery.**
- High priority: FCM attempts immediate delivery, waking a sleeping device and allowing limited network access even in Doze. Firebase explicitly names "food delivery updates" as a high-priority example ([Firebase — Android message priority](https://firebase.google.com/docs/cloud-messaging/android-message-priority); [Firebase — Setting message priority](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-priority)).
- Normal priority is the default; in Doze, delivery may be delayed to conserve battery ([Firebase — Android message priority](https://firebase.google.com/docs/cloud-messaging/android-message-priority)).
- The REST enum for `message.android.priority` is `NORMAL | HIGH`; `HIGH` is the default for notification messages ([Firebase — FCM REST reference](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages)).

**Notification vs data, by app state.**
- Foreground: notification, data, or both → `onMessageReceived`.
- Background: notification → system tray; data → `onMessageReceived`; both → notification in tray, data in the launch intent extras.
- Notification-only messages are displayed by the FCM SDK; `onMessageReceived` is not called for them in the background ([Firebase — Receive messages](https://firebase.google.com/docs/cloud-messaging/android/receive); [Firebase — Message types](https://firebase.google.com/docs/cloud-messaging/customize-messages/set-message-type)).
- Capacitor: "This plugin does support data-only notifications, but will NOT call `pushNotificationReceived` if the app has been killed. To handle this scenario, you will need to create a service that extends `FirebaseMessagingService`" ([Capacitor — Push Notifications](https://capacitorjs.com/docs/apis/push-notifications)).
- The plugin's own service only forwards to JS; it does not add custom killed-state handling beyond the platform's tray behavior (`MessagingService.java` above).

**Net effect for this app:** because the payload already contains `notification` + `data` + `android.priority: 'high'`, a backgrounded or killed app should get a tray notification that wakes the device; the data routes the tap once the app opens. The remaining gaps are (a) token registration, (b) fire-and-forget cutoff, (c) the 10 s foreground poll, (d) instrumentation.

### 2.3 Recommended fix

**Step 0 — correct the brief and diagnose.** Confirm `NEXT_PUBLIC_NATIVE_PUSH_ENABLED=true` in the APK build and that a native row lands in `push_subscriptions` (`select platform, count(*) from push_subscriptions group by 1`). If native count is 0, no amount of `after()` work helps. Send a test FCM message and confirm HTTP 200 + a device tray notification.

**Step 1 — replace fire-and-forget with `after()`.** In the three call sites:
```ts
import { after } from 'next/server';

after(async () => {
  try {
    await notifyRidersOfOrder(orderId);
  } catch (err) {
    logger.error('rider push failed:', err);
  }
});
```
This keeps the invocation alive for the FCM fan-out without blocking the owner's accept response. Model it on `kickWhatsAppOutboxSafe()` already in `src/app/actions/orderActions.ts` (lines 49–64), which wraps `after` in a `typeof after === 'function'` guard. `after` is allowed in a Server Function ([Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after)).

**Step 2 — add durability if the bell must not be lost.** Insert `orderId` into a Supabase Queue in the action, and have a worker/cron drain it and call `notifyRidersOfOrder`. Queues give guaranteed delivery within the visibility window ([Supabase — Queues](https://supabase.com/docs/guides/queues)). A simpler equivalent is a `push_outbox` table (`order_id`, `status`, `attempts`, `next_attempt_at`) drained by the existing daily cron or an external scheduler. Choose one; do not add both.

**Step 3 — keep the payload as notification + data.** Do not switch to data-only. The notification block is what displays in the tray when the app is backgrounded/killed; the data block is what routes the tap ([Firebase — Receive messages](https://firebase.google.com/docs/cloud-messaging/android/receive)). Keep `android.priority: 'high'` and a stable `android.notification.tag` so re-sends collapse instead of stacking.

**Step 4 — tap routing.** The plugin forwards taps via `pushNotificationActionPerformed`; ensure the app reads `data.route` / `data.orderId` and navigates to the order. `pushNotificationReceived` only fires while the WebView is alive ([Capacitor — Push Notifications](https://capacitorjs.com/docs/apis/push-notifications)).

**Step 5 — foreground poll.** Keep 10 s; it is a fallback once push is reliable. A shorter 3–5 s poll only helps an open app and increases reads. Do not use polling as the primary channel.

**Step 6 — instrument each hop.** Log, per push: `accept_at` (owner action start), `after_scheduled_at`, `send_start`, `fcm_status` / message name, and on-device `received_at` from `pushNotificationReceived` (foreground) or `pushNotificationActionPerformed` (tap). Because a killed app does not run JS at receipt, exact device-receive time for the tray notification is not observable from the WebView; use the notification-shown time from `adb logcat`/the plugin's native log, or report tap-to-open instead `[unverified: no first-party FCM delivery-receipt API]`. Store these in a small `push_delivery_log` table or structured `logger` lines, then compute accept→FCM-send p50/p95 and tap→open.

### 2.4 Code-level API details

- FCM HTTP v1 send: `POST https://fcm.googleapis.com/v1/projects/{projectId}/messages:send` with `Authorization: Bearer <OAuth2 access token>` and
```json
{ "message": {
  "token": "<device token>",
  "notification": { "title": "...", "body": "..." },
  "data": { "orderId": "...", "route": "/rider/dashboard" },
  "android": { "priority": "high", "notification": { "channel_id": "default", "tag": "order-<id>" } }
}}
```
([Firebase — FCM REST reference](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages)).
- `after`: `import { after } from 'next/server'`; callback may call `cookies()`/`headers()` in Server Functions/Route Handlers, not in Server Components ([Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after)).
- Capacitor listeners: `PushNotifications.addListener('registration', ...)`, `'registrationError'`, `'pushNotificationReceived'`, `'pushNotificationActionPerformed'` ([Capacitor — Push Notifications](https://capacitorjs.com/docs/apis/push-notifications)).
- DO/DO NOT: a 404/410 from FCM means the token is dead and should be deleted (the repo already does this); keep that behavior.

### 2.5 Risks

- `after` is best-effort and bounded by `maxDuration`; do not claim guaranteed delivery from it ([Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after); [Vercel — Functions Limits](https://vercel.com/docs/functions/limitations)).
- High priority is for user-visible, time-sensitive messages; overusing it drains battery. This order alert qualifies ([Firebase — Android message priority](https://firebase.google.com/docs/cloud-messaging/android-message-priority)).
- Notification + data changes tap routing; test the tap payload on a killed app, not just foreground.
- Do not add a custom `FirebaseMessagingService` unless you need to process data while killed; the plugin already registers one, and a second `MESSAGING_EVENT` service can conflict `[unverified: depends on manifest merge]`.
- If `NEXT_PUBLIC_NATIVE_PUSH_ENABLED` is false in the shipped APK, all server work is moot.

### 2.6 What to verify

1. `select platform, count(*) from push_subscriptions group by 1` — native count still 0?
2. Is `NEXT_PUBLIC_NATIVE_PUSH_ENABLED=true` baked into the APK? (Grep the build env / `capacitor.config.ts` usage; the hook reads it at line 45.)
3. Does a test `notifyRidersOfOrder` produce FCM HTTP 200 and a tray notification with the app foregrounded, backgrounded, and killed?
4. Are the three call sites still `void ...` (they are at lines 181, 223, 303)?
5. Does the tap pass `data.orderId` into the dashboard and open the order?
6. Measure accept→FCM-send p95 and tap→open before/after changing anything.

---

## 3. Ratings (#113)

### 3.1 Current repo behavior

- `src/app/actions/ratingActions.ts`:
  - `getDishRatingSummary` (customer) pages `dish_ratings` in 1,000-row chunks up to `MAX_RATING_PAGES = 100` → **100,000 rows per call**, then aggregates in JS (lines 171–197).
  - `getDishRatingBreakdown` (admin) does the same 100k scan, groups in JS, sorts by count, and returns the **3 most recent raw comments** per dish (lines 211–247).
  - `submitDishRatings` enforces order-verified ratings: customer session matches the order, `order_status === 'delivered'`, and the order is not refunded / does not have a refund in flight (lines 69–87). Dish must be in the order (lines 89–98). Comments are sanitized and capped at 500 chars.
  - `DEFAULT_RATING_THRESHOLD = 3`; the effective threshold comes from `app_settings.rating_display_threshold`.
- `src/components/admin/DishRatingsPanel.tsx` shows the threshold input, `average (count)`, and up to 3 raw comments per dish.
- Schema `supabase/migrations/20261018000300_create_dish_ratings.sql`: `dish_ratings(id, order_id, menu_item_id, rating 1..5, comment, created_at)`; unique `(order_id, menu_item_id)`; single-column index on `menu_item_id`; RLS service-role-only. `20261019000000_harden_dish_ratings.sql` revokes public/anon/authenticated.
- `src/hooks/useDishRatings.ts` calls `getDishRatingSummary` on the customer path; `src/app/admin/menu/page.tsx` calls `getDishRatingBreakdown()` on a `force-dynamic` page.

### 3.2 Official guidance (how the platforms aggregate)

- **Uber Eats:** "based on your average customer rating, weighted for the past 90 days, using only ratings submitted from completed orders" ([Uber Help — How is the "Ratings" metric calculated](https://help.uber.com/merchants-and-restaurants/article/how-is-the-ratings-metric-calculated?nodeId=b402aeae-a7f5-49be-b456-2491dadc434f)). A later FAQ says the window now includes up to 4 years of counts, with the last 90 days weighted more strongly; no ratings cap; ratings rounded to the nearest 100/1,000; merchants cannot delete reviews ([Uber Help — Ratings FAQ](https://help.uber.com/en-AU/merchants-and-restaurants/article/ratings-faq?nodeId=142bda2b-1760-4570-8130-64cadc93eaee)).
- **Zomato:** "calculated using a proprietary weighted average that factors in recent experiences among other considerations"; the formula is not published; an algorithm also removes suspicious reviews ([Zomato — Guidelines and Policies](https://www.zomato.com/policies)). Do not present any specific Zomato formula as fact; it is explicitly proprietary `[unverified]`.
- **DoorDash:** the lifetime rating "uses an algorithm to calculate star ratings into one lifetime score. It combines historical star ratings and new emoji ratings, along with factors such as verified orders and repeat customers"; it may change over time "to put more importance on recent ratings and high-quality feedback". Customers can also see the average in the past week ([DoorDash Merchant — Customer Reviews](https://merchants.doordash.com/en-ca/learning-center/customer-reviews)). The exact weights cannot be computed externally.
- **Google:** "The review score is the average of all ratings published on Google for that place or business"; a new review can take up to 2 weeks to change the score ([Google Business Profile Help — Review scores](https://support.google.com/business/answer/4801187)). Plain average, no documented recency weighting.
- **Synthesis:** all four restrict ratings to real transactions; three of four signal recency; only Google documents a plain lifetime average. None publishes a numeric minimum. A 90-day window plus an all-time average is a defensible, explainable design; a specific "minimum 10 ratings" is a product rule, not industry practice `[unverified]`.

**Postgres / API mechanics.**
- `date_trunc(field, source)` truncates a timestamp to a precision (day/week/month/quarter/year) and supports a time-zone argument ([PostgreSQL — Date/Time Functions](https://www.postgresql.org/docs/current/functions-datetime.html)).
- A multicolumn B-tree index is most efficient with constraints on the leading (leftmost) columns; it can serve any prefix of its columns ([PostgreSQL — Multicolumn Indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html)).
- PostgREST supports aggregate functions in `select` (`amount.avg()`, `count()`), and groups automatically by the non-aggregate selected columns ([PostgREST — Aggregate Functions](https://docs.postgrest.org/en/stable/references/api/aggregate_functions.html)). Whether this Supabase project has PostgREST aggregates enabled is a server setting, not visible in the repo `[unverified]`; an RPC avoids that dependency.

### 3.3 Recommended fix

**Replace the 100k JS scan with SQL aggregates.** Prefer an RPC (`security definer`, pinned `search_path`, execute granted to `service_role` only) over PostgREST aggregates, so behavior does not depend on a server flag. This is additive and restaurant-neutral.

```sql
-- Per-dish aggregate: all-time + 90-day window, threshold applied in SQL.
create or replace function public.get_dish_rating_stats(p_min_count int default 3)
returns table (
  menu_item_id uuid,
  average numeric,
  rating_count bigint,
  average_90d numeric,
  count_90d bigint,
  last_rated_at timestamptz
)
language sql
stable
security definer
set search_path = public
as $$
  select
    dr.menu_item_id,
    round(avg(dr.rating)::numeric, 1) as average,
    count(*)::bigint as rating_count,
    round(avg(dr.rating) filter (
      where dr.created_at >= now() - interval '90 days'
    )::numeric, 1) as average_90d,
    count(*) filter (
      where dr.created_at >= now() - interval '90 days'
    )::bigint as count_90d,
    max(dr.created_at) as last_rated_at
  from public.dish_ratings dr
  where dr.menu_item_id is not null
  group by dr.menu_item_id
  having count(*) >= p_min_count;
$$;

revoke all on function public.get_dish_rating_stats(int) from public, anon, authenticated;
grant execute on function public.get_dish_rating_stats(int) to service_role;
```

```sql
-- Time-bucketed trend (week by default; pass 'day' or 'month' as needed).
create or replace function public.get_dish_rating_trend(
  p_days int default 90,
  p_bucket text default 'week'
)
returns table (
  menu_item_id uuid,
  bucket timestamptz,
  average numeric,
  rating_count bigint
)
language sql
stable
security definer
set search_path = public
as $$
  select
    dr.menu_item_id,
    date_trunc(p_bucket, dr.created_at) as bucket,
    round(avg(dr.rating)::numeric, 1) as average,
    count(*)::bigint as rating_count
  from public.dish_ratings dr
  where dr.menu_item_id is not null
    and dr.created_at >= now() - make_interval(days => p_days)
  group by dr.menu_item_id, date_trunc(p_bucket, dr.created_at)
  order by dr.menu_item_id, bucket;
$$;

revoke all on function public.get_dish_rating_trend(int, text) from public, anon, authenticated;
grant execute on function public.get_dish_rating_trend(int, text) to service_role;
```

```sql
-- Optional 1-5 distribution for the owner panel (one row per dish).
select
  menu_item_id,
  count(*) filter (where rating = 5) as r5,
  count(*) filter (where rating = 4) as r4,
  count(*) filter (where rating = 3) as r3,
  count(*) filter (where rating = 2) as r2,
  count(*) filter (where rating = 1) as r1
from public.dish_ratings
where menu_item_id is not null
group by menu_item_id;
```

**Indexing.** Add a composite index that matches the per-dish time queries:
```sql
create index if not exists idx_dish_ratings_menu_created
  on public.dish_ratings (menu_item_id, created_at desc);
```
The existing single-column `idx_dish_ratings_menu_item` becomes redundant (the composite serves the `menu_item_id` prefix) and can be dropped in a later, confirmed migration. If the aggregate is read-hot and the table is large, consider `include (rating)` for an index-only scan, at the cost of a larger index; measure first ([PostgreSQL — Multicolumn Indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html)). For a trend across all dishes, the `(menu_item_id, created_at)` index still helps because the function filters by both; a bare `created_at` index is only needed if you add a global (not per-dish) trend.

**Order-verified invariant.** It is already enforced at submission (`submitDishRatings`). A rating submitted on a delivered order that is refunded later stays in the aggregate. For v1, accept the submission-time guarantee and document it. If strict "currently verified only" is required, add an additive `is_verified boolean not null default true` to `dish_ratings`, set it `false` when an order is refunded, and add `and dr.is_verified` to the RPCs. Do not join `orders` on every aggregate read unless profiling shows it is cheap.

**Rewire the actions.**
- `getDishRatingSummary`: call the stats RPC with the configured threshold; map to the existing `DishRatingsMap`. No pagination.
- `getDishRatingBreakdown`: call stats + distribution + trend RPCs; return averages/counts/trend, not a 100k scan. Move the 3 raw comments to a separate, paginated `getRecentComments(menuItemId, limit, offset)` call behind an owner click, so the default payload carries no raw dump.
- Keep `submitDishRatings` unchanged (it owns verification and sanitization).

**UI.** Show average, count, 90-day average, a small trend sparkline, 1–5 distribution, and lowest-rated dishes. Put raw comments behind pagination/moderation. Label the window ("Last 90 days") and keep the display threshold as an explicit product rule. This mirrors the documented patterns: recency-weighted for the recent signal, all-time for the stable score ([Uber Help — Ratings FAQ](https://help.uber.com/en-AU/merchants-and-restaurants/article/ratings-faq?nodeId=142bda2b-1760-4570-8130-64cadc93eaee); [Google Business Profile Help — Review scores](https://support.google.com/business/answer/4801187)).

### 3.4 Code-level API details

- `date_trunc('week', created_at)` yields Monday-based week buckets; `'day'`/`'month'` work the same way; the 3-arg form accepts a time zone ([PostgreSQL — Date/Time Functions](https://www.postgresql.org/docs/current/functions-datetime.html)).
- `filter (where ...)` inside an aggregate gives windowed counts/averages in one pass (standard SQL, supported by Postgres).
- `make_interval(days => p_days)` avoids string-building the interval.
- RPC call from a Server Action: `supabaseAdmin.rpc('get_dish_rating_stats', { p_min_count: threshold })`; `supabaseAdmin.rpc('get_dish_rating_trend', { p_days: 90, p_bucket: 'week' })`.
- If you instead use PostgREST aggregates: `.select('menu_item_id, average:rating.avg(), rating_count:rating.count()')` groups automatically ([PostgREST — Aggregate Functions](https://docs.postgrest.org/en/stable/references/api/aggregate_functions.html)); verify the server flag first.

### 3.5 Risks

- The migration must stay restaurant-neutral (no seeds, no brand/coords); RPCs and indexes qualify.
- `security definer` must pin `search_path` and revoke public/anon/authenticated, consistent with the table's existing service-role lockdown.
- Rounding: keep one decimal to match the current `Math.round(x*10)/10`.
- Dropping the old `menu_item_id` index is optional and should be a separate confirmed migration, after verifying no query depends on it.
- A rating on a later-refunded order counts unless you add the `is_verified` flag; decide and document.

### 3.6 What to verify

1. `select count(*) from dish_ratings` and the growth rate — confirms the 100k ceiling is real or theoretical.
2. How often `getDishRatingSummary` runs (`src/hooks/useDishRatings.ts`) — the customer hot-path cost.
3. Whether PostgREST aggregate functions are enabled on this Supabase project `[unverified]`; if not, the RPC is mandatory.
4. Whether orders can be refunded after a rating is submitted; if yes, decide on `is_verified`.
5. Whether comments can contain customer PII before exposing them to owners; keep them behind a click/pagination.
6. That the threshold (`rating_display_threshold`) is applied in SQL, not in JS, so the RPC returns only displayable dishes.

---

## Sources

**Refunds (#109)**
- [Razorpay — Refunds](https://razorpay.com/docs/payments/refunds/) — refund types; `pending`/`processed`/`failed`; source refunds.
- [Razorpay — Refunds Entity](https://razorpay.com/docs/api/refunds/entity) — status meanings; `speed_processed` normal = 5–7 working days; full entity fields.
- [Razorpay — Refunds Webhook Events](https://razorpay.com/docs/webhooks/refunds/) — four events; sample payloads; `refund.entity` / `payment.entity` fields; auto-refund `captured: false`.
- [Razorpay — Webhooks Best Practices](https://razorpay.com/docs/webhooks/best-practices/) — 24 h exponential-backoff retries then disable; non-2xx is failure; poll for critical sync; dedupe.
- [Razorpay — What is Cash on Delivery](https://razorpay.com/learn/business-banking/what-is-cash-on-delivery) — COD refunds are manual payouts.
- [Razorpay — COD refund process](https://razorpay.com/learn/business-banking/cash-on-delivery-isnt-the-problem-your-refund-process-is) — manual COD refunds, reconciliation risk.
- [Razorpay Node SDK — Refund docs](https://github.com/razorpay/razorpay-node/blob/master/documents/refund.md) — `payments.refund`, `fetchRefund`, `fetchMultipleRefund`, response fields.
- [Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after) — stable v15.1; `waitUntil`; max-duration bound.
- [Vercel — Cron Jobs Usage & Pricing](https://vercel.com/docs/cron-jobs/usage-and-pricing) — Hobby once/day; Pro once/minute.
- [Vercel — Functions Limits](https://vercel.com/docs/functions/limitations) — Hobby 300 s; Pro 800 s.
- [Supabase — Queues](https://supabase.com/docs/guides/queues) — `pgmq`; guaranteed delivery within a visibility window.

**Rider bell (#110)**
- [Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after) — Server Function support; `waitUntil`; not durable.
- [Firebase — Setting message priority](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-priority) — normal vs high; high wakes Doze.
- [Firebase — Android message priority](https://firebase.google.com/docs/cloud-messaging/android-message-priority) — food delivery updates should be high; Doze behavior.
- [Firebase — Receive messages](https://firebase.google.com/docs/cloud-messaging/android/receive) — foreground/background routing table.
- [Firebase — Message types](https://firebase.google.com/docs/cloud-messaging/customize-messages/set-message-type) — notification+data behavior by app state.
- [Firebase — FCM REST reference](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages) — `android.priority` enum and message shape.
- [Capacitor — Push Notifications](https://capacitorjs.com/docs/apis/push-notifications) — data-only not delivered to `pushNotificationReceived` when killed; `FirebaseMessagingService`; listeners.
- Repo: `node_modules/@capacitor/push-notifications/android/src/main/java/com/capacitorjs/plugins/pushnotifications/MessagingService.java` — plugin service forwards to JS only; no custom killed-state handling.

**Ratings (#113)**
- [Uber Help — How is the "Ratings" metric calculated](https://help.uber.com/merchants-and-restaurants/article/how-is-the-ratings-metric-calculated?nodeId=b402aeae-a7f5-49be-b456-2491dadc434f) — weighted average, past 90 days, completed orders only.
- [Uber Help — Ratings FAQ](https://help.uber.com/en-AU/merchants-and-restaurants/article/ratings-faq?nodeId=142bda2b-1760-4570-8130-64cadc93eaee) — 4-year counts with last 90 days weighted more; no cap; rounding; no deletion.
- [Zomato — Guidelines and Policies](https://www.zomato.com/policies) — proprietary weighted average factoring recent experiences; formula not published.
- [DoorDash Merchant — Customer Reviews](https://merchants.doordash.com/en-ca/learning-center/customer-reviews) — algorithm combining historical stars, emoji, verified orders, repeat customers; may weight recent.
- [Google Business Profile Help — Review scores](https://support.google.com/business/answer/4801187) — average of all published ratings; up to 2-week lag.
- [PostgreSQL — Date/Time Functions](https://www.postgresql.org/docs/current/functions-datetime.html) — `date_trunc`.
- [PostgreSQL — Multicolumn Indexes](https://www.postgresql.org/docs/current/indexes-multicolumn.html) — leftmost-prefix rule.
- [PostgREST — Aggregate Functions](https://docs.postgrest.org/en/stable/references/api/aggregate_functions.html) — `column.avg()`, `count()`, automatic grouping.

**Repo evidence (read-only)**
- `src/lib/refundExecution.ts`, `src/lib/refundRecovery.ts`, `src/lib/refundAmount.ts`, `src/lib/webhookHandlers.ts`
- `src/app/actions/orderActions.ts` (`updateRefundStatus`, lines 1498–1597; `after` import/usage lines 4, 51)
- `src/app/actions/ownerActions.ts` (`acceptOrder`/`markFoodReady` push at 181/223; `initiateRefund` at 1367)
- `src/app/actions/adminActions.ts` (push at 303)
- `src/app/actions/ratingActions.ts`, `src/components/admin/DishRatingsPanel.tsx`, `src/hooks/useDishRatings.ts`, `src/app/admin/menu/page.tsx`
- `src/lib/riderPush.ts`, `src/hooks/usePushRegistration.ts`, `src/app/rider/dashboard/page.tsx`, `capacitor.config.ts`
- `supabase/migrations/20261018000300_create_dish_ratings.sql`, `.../20261019000000_harden_dish_ratings.sql`, `.../20261026000000_order_refunded_amount.sql`
- `vercel.json`, `src/app/api/cron/recover-refunds/route.ts`

**Not verified / plan-specific**
- Vercel plan for this project (Hobby vs Pro) `[unverified]`.
- Whether the live Razorpay webhook is subscribed to the four refund events `[unverified]`.
- Live `push_subscriptions` platform split and `dish_ratings` row count `[unverified]`.
- Whether PostgREST aggregate functions are enabled on this Supabase project `[unverified]`.
- Exact FCM device-receive latency and a per-message delivery receipt: FCM has no documented end-to-end delivery receipt API at the time of writing `[unverified]`.
- Zomato's and DoorDash's exact rating weights are proprietary and not computable `[unverified]`.
- Whether a second custom `FirebaseMessagingService` conflicts with the plugin's service depends on the merged manifest `[unverified]`.

---

## What this changes in the issue briefs

- **#109:** The brief's "manual refund never writes `refunded_amount`" is confirmed and localized to `updateRefundStatus` (orderActions.ts 1498–1597), whose `select` omits `cancellation_refund_amount`. Add an explicit amount parameter and write `refunded_amount` for non-provider refunds only. The provider-confirmed path is correct and must not be weakened. Hourly cron is **not deployable on Vercel Hobby**; state the plan before promising an hourly sweep. The highest-value first action is still the Dashboard webhook subscription to the four refund events.
- **#110:** The brief is **wrong that the native payload is data-only** — `sendNative` already sends `notification` + `data` + `android.priority: 'high'`. The real gaps are (a) native token registration gated by `NEXT_PUBLIC_NATIVE_PUSH_ENABLED`, (b) the three `void notifyRidersOfOrder(...)` call sites, and (c) no instrumentation. Fix (a) first, replace `void` with `after()`, keep notification+data, and use a queue only if delivery must be guaranteed.
- **#113:** The brief's direction is confirmed by first-party sources: Uber uses a 90-day weighted average on completed orders; Zomato and DoorDash use proprietary recency-weighted algorithms; Google uses a plain average. None documents a numeric minimum. Replace the 100k-row JS scan with `security definer` SQL RPCs (`get_dish_rating_stats`, `get_dish_rating_trend`, optional distribution), add `(menu_item_id, created_at desc)`, and move raw comments behind pagination. Keep the display threshold as an explicit product rule, not an industry claim.

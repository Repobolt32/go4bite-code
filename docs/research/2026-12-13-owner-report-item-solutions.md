# Owner report — solutions for the remaining untriaged items

Date: 2026-12-13
Scope: Items 3, 4, 5, 6a, 7, 8, 9, 10 from `review-testing.md` (issues #109, #110, #112, #113 where they exist).
Method: read-only repo inspection plus primary-source web research. No code, workflow, issue, config, or DB change was made.
Rule: every checkable claim carries a source (URL + short title). Claims I could not verify are tagged `[unverified]`. Live-database observations quoted from the report are marked as such and were not re-queried in this pass.

---

## Item 3 — Refunds lag in the app, and manual "refunded" can lie (issue #109)

### Current behavior (repo evidence)

**Provider-confirmed close-out exists and is correct in the main path.**

- `src/lib/refundExecution.ts` (`executeRefund`) only closes an order when the Razorpay refund receipt has `status === 'processed'`. A `pending` receipt leaves `payment_status = 'refund_processing'`; a thrown call re-fetches the payment and checks `amount_refunded` before deciding anything; a partial refund leaves `requires_refund`.
- `src/lib/webhookHandlers.ts` (`handleRefundEvent`) handles `refund.created`, `refund.processed`, `refund.failed`, re-fetches the payment's lifetime `amount_refunded`, and compares it to `resolveStageRefundAmountPaise` before writing `payment_status = 'refunded'`. `refund.failed` flags `requires_refund`.
- `src/app/api/webhook/razorpay/route.ts` verifies the HMAC on the raw body, requires `x-razorpay-event-id`, claims an idempotency row (`duplicate` / `in_flight` / `unavailable`), and returns 5xx on handler failure so Razorpay retries.
- `src/lib/webhookEventLedger.ts` + migrations `20261020000000_webhook_event_ledger.sql`, `20261101000001_webhook_event_status_lifecycle.sql`, `20261122000001_webhook_event_processed_note.sql`.

**There is a second, daily-only closer.**

- `src/lib/refundRecovery.ts` (`runRefundRecovery`) sweeps `payment_status = 'refund_processing'`, re-reads `amount_refunded`, and closes the order only when the provider has refunded at least the stage entitlement. It also sweeps stale `requires_refund` rows after a 30-minute grace and auto-refunds cancelled, undelivered orders.
- `/api/cron/recover-refunds` is scheduled in `vercel.json` at `0 0 * * *` (00:00 UTC, once a day). So a refund whose webhook never arrives can sit in `refund_processing` for up to ~24 hours.
- `/api/cron/reconcile-payments` is **not** a refund closer: `src/lib/paymentVerify.ts` classifies any payment with `amount_refunded > 0` as `already-refunded` (P5) and the route deliberately leaves it untouched.

**The manual owner action does not record the amount.**

- `src/app/actions/orderActions.ts` → `updateRefundStatus`:
  - For online payments in `paid` / `requires_refund` / `refund_processing`, it delegates to `initiateRefund` (provider truth).
  - For COD/cash it sets only `refund_status = 'refunded'` and deliberately leaves `payment_status` alone (comment: `payment_status` tracks provider capture).
  - It **never writes `refunded_amount`**. That is the most likely source of the NULL-`refunded_amount` rows the report noticed.
- `refundExecution` and `refundRecovery` do write `refunded_amount` when the provider confirms, so online refunds closed by the provider are not NULL.

**Timing is inherent, not a bug.**

- Razorpay's own refund lifecycle page says a Normal Refund takes "5-7 working days", an Instant Refund is "almost immediately", and Batch Refund "70 minutes"; refunds start at `pending` and end at `processed` or `failed` ([Razorpay — Refunds](https://razorpay.com/docs/payments/refunds/)).
- Refund webhook events are `refund.created`, `refund.processed`, `refund.failed`, `refund.speed_changed` ([Razorpay — Refunds Webhook Events](https://razorpay.com/docs/webhooks/refunds)).

**What the live ledger showed (report observation, not re-queried here).**

- The report's check of `webhook_events` found only `payment.captured`. That is consistent with the Razorpay webhook endpoint not being subscribed to refund events. It is not proof — old rows, a recent subscription, or a different endpoint would also explain it. Verify before changing code.

### Options

1. **Subscribe the existing endpoint to refund events (configuration only).** Add `refund.created`, `refund.processed`, `refund.failed`, `refund.speed_changed` in the Razorpay Dashboard. The handler and ledger already exist. Cost: minutes. Risk: none beyond duplicate delivery, which the ledger already handles.
2. **Make the recovery sweep hourly.** Change `vercel.json` to `0 * * * *`. Cost: one invocation per hour; it reads only `refund_processing` and stale `requires_refund` rows. Risk: Vercel plan cron-frequency limits — check the plan before committing (Hobby/pro tiers differ) `[unverified]`.
3. **Add a provider re-check action** ("Check with provider") on cancelled orders, calling a read-only refresh of `amount_refunded` and closing if the entitlement is met. Cost: one action + one button. Risk: owner-triggered double-refund is avoided because it only reads.
4. **Fix the manual mark.** For COD/cash (and any non-provider refund), write `refunded_amount` from an explicit amount field (default: stored entitlement) plus `refund_status = 'refunded'`. For online payments, never write it manually — the provider is truth. Cost: small code change. Risk: money field; per `CLAUDE.md` this needs approval and output+DB assertions, not mock-only tests.
5. **Fix the UI copy.** Say "Refund initiated — normal refunds take 5-7 working days" with the initiation timestamp, instead of an open-ended "processing".

### Recommendation (cost, risk, what to measure)

- **P0 (now, config):** confirm the webhook subscription on the live endpoint and add the four refund events. This is the single highest-value fix and needs no deploy. Then re-check `webhook_events` for `refund.*` rows on the next test refund.
- **P1 (money change, needs approval):** make `updateRefundStatus` write `refunded_amount` for non-provider refunds and leave online refunds to the provider. Do not weaken the #109 rule: `payment_status = 'refunded'` only after provider confirmation.
- **P2 (cheap resilience):** hourly `recover-refunds` if the plan allows it, plus a read-only "Check with provider" button.
- **Do not** change `reconcile-payments` to close refunds; its `already-refunded` guard exists to prevent a second full refund (P5).

Measure: count of `refund_processing` rows older than 24h; p50/p95 `refund_processing → refunded`; count of `refund.*` events in `webhook_events`; count of cancelled+`refunded` rows with NULL `refunded_amount`; owner "mark refunded" clicks per week.

### Sources

- [Razorpay — Refunds](https://razorpay.com/docs/payments/refunds/) — Normal 5-7 working days; Instant almost immediately; Batch 70 minutes; `pending` → `processed`/`failed`.
- [Razorpay — Refunds Webhook Events](https://razorpay.com/docs/webhooks/refunds) — `refund.created`, `refund.processed`, `refund.failed`, `refund.speed_changed`.
- [Razorpay — Webhooks Best Practices](https://razorpay.com/docs/webhooks/best-practices) — at-least-once delivery, exponential-backoff retries for 24h then webhook disabled, dedupe with `x-razorpay-event-id`, answer within 5s, reconcile critical flows with the API.
- Repo: `src/lib/refundExecution.ts`, `src/lib/refundRecovery.ts`, `src/lib/webhookHandlers.ts`, `src/app/api/webhook/razorpay/route.ts`, `src/lib/paymentVerify.ts`, `src/app/actions/orderActions.ts`, `vercel.json`.

### What to verify in this repo

1. Razorpay Dashboard → Webhooks: does the live endpoint list the four refund events? If yes, the ledger gap is historic, not current.
2. `select event_type, count(*) from webhook_events group by 1` — does any `refund.*` appear after the subscription date?
3. `select count(*) from orders where order_status='cancelled' and refund_status='refunded' and refunded_amount is null` — confirms the manual-mark gap.
4. `select count(*) from orders where payment_status='refund_processing' and updated_at < now() - interval '24 hours'` — confirms whether the daily sweep is keeping up.
5. Vercel plan cron frequency limit `[unverified]`.
6. Whether `initiateRefund` returns only after a `processed` receipt or can return with `pending` (read its return path before touching the manual action).

---

## Item 4 — What the number on the customer page actually means (related ticket #39)

### Current behavior (repo evidence)

- `supabase/migrations/20261206000001_order_friendly_id.sql` assigns `friendly_id` from `order_daily_counters` per IST day, formatted `PREFIX-NNNN`, with a unique constraint on `(order_day, friendly_id)`. The prefix comes from `restaurant_profile.order_prefix` and defaults to `ORD`.
- Therefore the number is a **global daily serial across all customers**, not "the number of orders this customer has made". It resets every IST day, so `ORD-0001` recurs daily.
- `src/lib/formatFriendlyId.ts` renders `#<friendly_id>` and falls back to `#<uuid8>`; `src/app/track/order/[id]/page.tsx` shows it to the customer.
- Because uniqueness is per `(order_day, friendly_id)`, an admin search for `ORD-0042` can match one row per day unless the query also constrains the day or uses the full id.

### Options

1. **Keep the daily serial, relabel it.** Show "Order ORD-0042 · 13 Dec" and a one-line explanation in the owner UI. Customer-facing copy should not imply a personal order count. Cost: copy only (P3). Risk: none.
2. **Add a separate loyalty ordinal.** Compute "Your 3rd order" by counting that customer's prior orders at render time and display it as secondary text. Never use it as the order identifier. Cost: one count query per confirmation/track view (cheap with an index on customer+created_at). Risk: PII-free, but adds a read.
3. **Make the identifier globally unique.** Include the date (`ORD-20261213-0001`) or use a monotonic global serial. Cost: migration, trigger, search, and every UI that speaks the short code. Risk: breaks the short spoken reference riders and owners use.
4. **Per-customer serial as the identifier.** Reject: duplicates across customers, leaks order volume, and breaks the owner/rider reference.

### Recommendation (cost, risk, what to measure)

Keep the daily serial — it is the right operational identifier (short, speakable, no PII, resets daily). Change the **label and context**, not the ID. If the owner wants loyalty, add "Your Nth order here" as a derived, secondary line. When searching admin by friendly id, disambiguate by day (show the date in results, or scope the search to a date range). Cost: P3 copy + a small search-scoping change. Risk: near zero. Measure: support questions about "what number is this"; ambiguous search result rate.

### Sources

No external source applies; this is repo behavior. The owner's premise ("it is the number of orders they have made") is contradicted by the migration's global per-day counter.

### What to verify in this repo

1. `supabase/migrations/20261206000001_order_friendly_id.sql` — confirm the counter key is the day, not the customer.
2. The admin order search implementation — does it filter by `order_day` when searching `friendly_id`?
3. The customer track page copy — does it say "order number" or imply a personal count?
4. Whether any receipt/print layout shows only `friendly_id` without the date.

---

## Item 5 — "Too much time to load" (no linked issue)

### Current behavior (repo evidence)

**Prior performance work is already merged; do not restart it.**

- `docs/plans/2026-11-06-performance-page-load-navigation-PLAN.md` and `...-VERIFICATION-REPORT.md` record the completed P0/P1 work: `experimental.staleTimes` (`dynamic: 30`, `static: 180`), loading skeletons, Suspense on the customer home, `prefetch`, `optimizePackageImports: ['framer-motion']`, dynamic Maps, image formats. The de-`force-dynamic` item (T5.1) was explicitly **gated**, not abandoned.
- `src/tests/e2e/perf-navigation-prod.spec.ts` asserts prod-only behavior: Maps not loaded on first paint, skeleton `aria-busy`, zero RSC refetch, content swap under 150ms.
- `src/lib/perf.ts` provides `markNavClick` / `measureNavTransition`; `src/components/WebVitals` is mounted in `src/app/layout.tsx`.

**Current shape.**

- 14 of 24 `page.tsx` files still export `force-dynamic`: `/admin/{cancelled-orders,menu,offers,orders,plan,reports,riders,settings,settlements}`, `/checkout`, `/checkout/success`, `/`, `/rider`, `/setup`.
- 12 segments have `loading.tsx`; the root page streams `HomeSkeleton` behind `<Suspense>` and reads menu through `unstable_cache` (`src/lib/homeMenu.ts`).
- `vercel.json` pins the deployment region to `bom1`. Whether the Supabase project is in the same region is not visible in the repo.
- Next.js docs: `staleTimes` is **experimental** and the page says it is "not recommended for production"; defaults are `dynamic: 0`, `static: 5 minutes` ([Next.js — staleTimes](https://nextjs.org/docs/app/api-reference/config/next-config-js/staleTimes)).
- Next.js docs: `loading.js` will **not** show a fallback for a layout that reads uncached/runtime data; navigation blocks until the layout finishes ([Next.js — loading.js](https://nextjs.org/docs/app/api-reference/file-conventions/loading)).
- `next analyze` is available in Next 16.4+ (the repo is on `^16.4.6`), and `next build --analyze` produces analyzer data ([Next.js — CLI](https://nextjs.org/docs/app/api-reference/cli/next)).
- Supabase's pooled connection guidance: shared Supavisor pooler in transaction mode is the serverless recommendation; the dedicated PgBouncer pooler (Pro+) has lower latency but consumes compute; direct connections are for long-lived sessions ([Supabase — Connection pooling and limits](https://supabase.com/docs/guides/database/connecting-to-postgres/pooling-and-limits)).

### Options

1. **Measure before changing anything.** Break the complaint into surfaces (customer home, admin orders/menu, rider APK) and phases (TTFB, RSC render, hydration, first paint). Use the existing Web Vitals + nav marks, `next analyze`, and a prod-mode Lighthouse trace. Cheapest and prevents another speculative optimization round.
2. **De-`force-dynamic` read-heavy pages.** Convert the admin pages that are mostly reads to cached rendering with `revalidatePath` on mutation. Cost: 1-2 days, risk of stale data; needs per-page invalidation review.
3. **Fix blocking layouts.** If `src/app/admin/layout.tsx` or another layout reads auth/runtime data, move that read into the page or a Suspense boundary so the loading skeleton can appear. Cost: small, but touches auth.
4. **Check the data plane.** Confirm Supabase region vs `bom1`, use the pooled connection string, and inspect slow queries / N+1s behind the slow pages. Cost: config + query review.
5. **Bundle work.** Run `next analyze`; the known heavy client dependency (framer-motion) is already in `optimizePackageImports`, but the admin bundle also mounts framer-motion animations on navigation.
6. **Rider APK cold start is a separate track.** WebView boot, splash screen, and token refresh are not fixed by RSC caching.

### Recommendation (cost, risk, what to measure)

Do a one-day measurement pass first, then fix the top two offenders only. My prior is that the admin pages are the worst case (force-dynamic + serial auth/settings queries) and the customer home cold start is second (server render + hydration), but that is a hypothesis to confirm, not a finding. Expected cost: ~0.5 day measurement, 1-2 days per targeted fix. Risk: caching changes can serve stale money/order state — invalidate on every mutation and keep money pages dynamic. Do not remove `force-dynamic` from checkout, orders, or any page that reads live payment/order state without a per-page invalidation design.

Measure: p75 LCP/INP, TTFB, RSC fetch duration, nav content-swap time, and the same numbers split by surface and cold/warm navigation.

### Sources

- [Next.js — staleTimes](https://nextjs.org/docs/app/api-reference/config/next-config-js/staleTimes) — experimental; `dynamic` default 0s, `static` default 5 min.
- [Next.js — loading.js](https://nextjs.org/docs/app/api-reference/file-conventions/loading) — fallback is prefetched; layout runtime data blocks it.
- [Next.js — CLI (`next analyze`)](https://nextjs.org/docs/app/api-reference/cli/next) — `next analyze`, `next build --analyze`.
- [Supabase — Connection pooling and limits](https://supabase.com/docs/guides/database/connecting-to-postgres/pooling-and-limits) — shared Supavisor transaction mode for serverless; dedicated PgBouncer lower latency; direct for long-lived sessions.
- Repo: `next.config.ts`, `src/app/layout.tsx`, `src/app/page.tsx`, `src/app/admin/layout.tsx`, `src/lib/homeMenu.ts`, `vercel.json`, `docs/plans/2026-11-06-performance-page-load-navigation-*`.

### What to verify in this repo

1. Which surface the owner means (customer web, admin web, or rider APK). Ask once; do not guess.
2. Supabase project region vs `bom1` (dashboard, not repo).
3. Whether the deployed app uses the pooled connection string or a direct connection.
4. `next analyze` output for the admin routes and the customer home.
5. Whether any `layout.tsx` reads `cookies()`/`headers()`/uncached data (that silently disables the loading skeleton).
6. Whether `experimental.staleTimes` is acceptable in production given the docs' "not recommended for production" warning; the perf E2E already depends on it.

---

## Item 6a — The rider bell lags the owner's accept (issue #110)

### Current behavior (repo evidence)

**Push exists, but the live setup may not be delivering it.**

- `src/lib/riderPush.ts` (`notifyRidersOfOrder`) reads `push_subscriptions`, sends native FCM HTTP v1 messages for native tokens and `web-push` for web tokens, deletes a subscription on 404/410, and never throws.
- Native payload: `android.priority: 'high'`, `channel_id: 'default'`, data `{ orderId, route }` (data-only, no notification block).
- The report's live check found **5 web subscriptions and 0 native subscriptions**. If that is still true, Android riders receive no FCM push at all, and the bell depends entirely on polling. Re-verify; it is the difference between "latency" and "no channel".
- `src/app/rider/dashboard/page.tsx` polls every **10 seconds**, and explicitly skips the poll when `document.visibilityState === 'hidden'`. So with the app backgrounded or the screen off, web/WebView riders get nothing until they return; with the app open, worst-case lag is 10s plus network.
- Owner-side triggers call the push **fire-and-forget**: `void notifyRidersOfOrder(orderId).catch(...)` in `src/app/actions/ownerActions.ts` (`acceptOrder` at line ~181, `markFoodReady` at ~223) and `src/app/actions/adminActions.ts` (~303). On serverless, an un-awaited promise can be cut off when the response ends; Next.js documents `after()`/`waitUntil` as the supported way to keep work alive after the response, and notes `after` is best-effort and not durable ([Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after)).
- `acceptOrder` itself does **not** call Google; it uses stored distance or a straight-line estimate (`src/app/actions/riderActions.server.ts`, BUG-060). So the accept path is not blocked on routing.
- Capacitor's push plugin: "This plugin does support data-only notifications, but will NOT call `pushNotificationReceived` if the app has been killed. To handle this scenario, you will need to create a service that extends `FirebaseMessagingService`" ([Capacitor — Push Notifications](https://capacitorjs.com/docs/apis/push-notifications)).
- FCM receive docs: in the background, a notification-only message is tray-delivered, a data-only message goes to `onMessageReceived`, and a mixed payload splits (notification in tray, data in the intent extras) ([Firebase — Receive messages in an Android app](https://firebase.google.com/docs/cloud-messaging/android/receive)). The page does not define killed-state delivery; Capacitor's caveat does.
- Owner accept → rider bell therefore has four possible delays: (a) no native token, (b) fire-and-forget push cut off after the response, (c) 10s poll while foregrounded, (d) no delivery at all while killed with a data-only payload.

### Options

1. **Fix registration first.** Confirm the rider APK registers an FCM token into `push_subscriptions`, and that a test send reaches the device. Without this, nothing else matters. Cost: diagnostic.
2. **Use `after()` for the push.** Replace `void notify...` with `after(() => notifyRidersOfOrder(orderId))` so the platform keeps the invocation alive. For guaranteed delivery, move to a background job/queue instead; `after` is best-effort ([Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after)).
3. **Send a notification + data payload on Android.** The tray notification is what wakes a killed app; the data payload is what routes the tap to the order. This is the standard FCM pattern for exactly this case ([Firebase — Receive messages](https://firebase.google.com/docs/cloud-messaging/android/receive), [Capacitor — Push Notifications](https://capacitorjs.com/docs/apis/push-notifications)).
4. **Add a native `FirebaseMessagingService`** to handle data-only messages when killed. Cost: one Java class + manifest entry; duplicates some logic already in the WebView.
5. **Shorten the foreground poll** (e.g. 3-5s) as a stopgap. Cost: more reads; only helps an open app.

### Recommendation (cost, risk, what to measure)

Order of work: (1) verify a native token exists and an FCM send arrives — this is the likely root cause and costs little; (2) move the send into `after()` or a queue so it is not cut off; (3) send notification+data so killed apps still ring; (4) only then consider a native service or a faster poll. Cost: (1) diagnostic, (2) small, (3) small, (4) medium. Risk: notification+data changes tap routing; test the tap path. Do not claim a latency number until each hop is timestamped.

Measure: accept→push-send p95, FCM send success/failure, device receive time (log a client timestamp), tap→order-open time, and the native/web subscription split. Also measure how often the app is foregrounded at accept time.

### Sources

- [Capacitor — Push Notifications](https://capacitorjs.com/docs/apis/push-notifications) — data-only not delivered to `pushNotificationReceived` when killed; use `FirebaseMessagingService`.
- [Firebase — Receive messages in an Android app](https://firebase.google.com/docs/cloud-messaging/android/receive) — foreground/background routing table; notification vs data behavior.
- [Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after) — runs after the response via `waitUntil`; best-effort, not durable.
- Repo: `src/lib/riderPush.ts`, `src/app/actions/ownerActions.ts`, `src/app/actions/adminActions.ts`, `src/app/rider/dashboard/page.tsx`, `src/app/actions/riderActions.server.ts`, `docs/superpowers/plans/2026-10-14-rider-push-notifications-plan.md`.

### What to verify in this repo

1. `select platform, count(*) from push_subscriptions group by 1` — is the native count still 0?
2. Does the rider APK request notification permission and register a token? Check the registration hook and the device log.
3. Did a test `notifyRidersOfOrder` call produce an FCM 200 and a device notification?
4. Are the triggers still `void ...` (not `after`/queue)?
5. Does the native payload include a `notification` block, or only `data`?
6. Item 6b (#111, owner bell keeps ringing after dashboard off) is a separate defect; do not fold it into this fix.

---

## Item 7 — Batching has no minimum-distance rule (issue #112)

### Current behavior (repo evidence)

- `src/lib/batch.ts`: the rule is purely delay-based —
  `batched_eta_min_stop2 <= solo_eta_min_stop2 + PROMISE_BUFFER_MIN` **and** `batched_eta_min_stop2 <= promise_min_stop2`, with `PROMISE_BUFFER_MIN = 10` minutes and `BATCH_MAX_SIZE = 2`.
- `src/lib/batchMatrix.ts` uses haversine only as a pre-filter, then one Routes matrix call; `verdictFor` applies the same delay rule. `resolveBatchGate` is the wrapper used by actions.
- `supabase/migrations/20260923000000_batch_delay_gate.sql` mirrors the rule in SQL and raises `batch_delay_rule_failed`; the cap of 2 is enforced there too.
- There is **no minimum drop-off separation, no maximum added distance, and no route-efficiency ratio**.
- Fallback estimates use `ROAD_FACTOR_KM = 1.3` and `ASSUMED_TWO_WHEELER_KMPH = 22` when the matrix is unavailable; these can under- or over-state a detour.
- Uber's official batching post says batching weighs "the risk of failing to ever find a Delivery Person" against "the time a customer waits", uses "the distance between merchants and eaters, prep times, predicted delivery times" and "the current availability of delivery people", notes "delivery times may be longer than non-batched trips", and says "our systems limit orders from being batched if delivery times are expected to be extensive" ([Uber — Everything you need to know about triple batching](https://www.uber.com/nz/en/blog/triple-batching-for-restaurants)).
- No first-party numeric threshold (e.g. "10 minutes" or "3 km") was found in Uber's post. The 10-minute buffer is this repo's own rule, not an industry standard.
- A Swiggy Bytes article on assignment/routing exists but could not be fetched (connection timeout), so no claim is made from it ([Swiggy Bytes — Assignment & Routing Optimization, Part I](https://bytes.swiggy.com/assignment-routing-optimization-for-swiggy-instamart-delivery-part-i-2e8fb3115463), not retrieved).

### Options

1. **Add a cheap straight-line separation cap** as a pre-filter before the matrix: if the two drop-offs are more than N km apart, not batchable. Cost: one comparison; also reduces matrix calls. Risk: rejects some legitimate pairs in dense areas; tune N.
2. **Add a maximum added distance/time** on top of the existing 10-minute cap: `batched_distance <= solo1 + solo2` (no detour beyond the sum) and/or added distance ≤ N km. Cost: small; uses the matrix result already fetched.
3. **Add a route-efficiency ratio**: `batched_distance <= 1.3 × (solo1 + solo2)`. Cost: small. Risk: ratio can be gamed by very short solo routes; pair with an absolute cap.
4. **Eligibility gates**: same restaurant (already implied by the single-restaurant template, but make it explicit for multi-tenant), both paid/confirmed, compatible prep windows, no cold-chain conflict.
5. **Shadow mode first**: log verdicts for a week without changing behavior, then set thresholds from observed detour distribution.

### Recommendation (cost, risk, what to measure)

Add two explainable gates: (a) drop-off separation pre-filter (start at ~3 km straight-line, tune from data), and (b) batched route distance no greater than the sum of the two solo distances, with the existing added-ETA ≤ 10 min cap. Keep the cap at 2. Run in shadow mode for 1-2 weeks: log the verdict, the added ETA, the added distance, and the separation. Then enforce and tune. Cost: low code, fewer matrix calls. Risk: fewer batches → higher delivery cost and possibly slower solo dispatch; that is the trade the owner is asking to make explicitly. Do not claim a "correct" threshold from industry sources — none publish one.

Measure: batch acceptance rate, added ETA p50/p95, on-time delivery rate, customer wait p95, rider earnings per hour, and the count of batches that would have been rejected by each proposed gate.

### Sources

- [Uber — Everything you need to know about triple batching](https://www.uber.com/nz/en/blog/triple-batching-for-restaurants) — factors considered; longer delivery times; batching limited when delays are extensive. No numeric threshold.
- [Swiggy Bytes — Assignment & Routing Optimization for Swiggy Instamart Delivery, Part I](https://bytes.swiggy.com/assignment-routing-optimization-for-swiggy-instamart-delivery-part-i-2e8fb3115463) — not reachable at research time; no claim used.
- Repo: `src/lib/batch.ts`, `src/lib/batchMatrix.ts`, `supabase/migrations/20260923000000_batch_delay_gate.sql`.

### What to verify in this repo

1. Whether `batchMatrix.ts`'s haversine pre-filter already has a distance threshold (read the constant) — if it does, the report's "no minimum distance" is only true past the pre-filter.
2. Whether the matrix result exposes per-leg distance (needed for option 2) or only total duration.
3. Whether batching is owner-triggered only (`combineAndDispatch`) or also automatic; the rule's blast radius depends on it.
4. Whether any store currently has real batched orders to backtest against; if not, use synthetic pairs from historical concurrent orders.
5. Whether the SQL gate and TS gate still match exactly (they must; a divergence is a bug).

---

## Item 8 — OTP confirm and dispatch wait on Google Routes (no linked issue)

### Current behavior (repo evidence)

- `src/app/actions/riderActions.server.ts` → `verifyRiderPickupCode`: after the `verify_pickup_code` RPC succeeds, it loops over the dispatched order ids and does `await ensureOrderRoutePolyline(id)` **before returning**, for each stop. The rider's "Confirm pickup" therefore waits on Google.
- `src/app/actions/ownerActions.ts` → `dispatchOrder`: after `dispatch_pickup_order` succeeds, it also loops and `await ensureOrderRoutePolyline(id)` per stop before returning.
- `src/lib/googleRoutes.ts` → `postComputeRoutes` uses `AbortSignal.timeout(8000)` (8 seconds) and the field mask `routes.distanceMeters,routes.duration,routes.polyline.encodedPolyline`.
- `src/lib/orderRoute.ts` returns an existing stored polyline immediately; only a missing route triggers the Google call. So the cost is paid once per order, on whichever request first needs it — usually dispatch or OTP.
- Google's Routes docs: the response field mask is mandatory and can be `$fields`/`fields` or `X-Goog-FieldMask`; Google discourages the wildcard and top-level `routes`; `routingPreference` is allowed only for `DRIVE`/`TWO_WHEELER`, and "if the routing preference results in an error or an extra long latency, then an error is returned" ([Google — computeRoutes](https://developers.google.com/maps/documentation/routes/reference/rest/v2/TopLevel/computeRoutes)). No numeric latency SLA or timeout is documented `[unverified]`.
- Supabase offers a native queue built on `pgmq` ("Messages added to Queues are guaranteed to be delivered to your consumers"; delivered once within a customizable visibility window) ([Supabase — Queues](https://supabase.com/docs/guides/queues)).
- Supabase Cron is `pg_cron` and can run SQL, database functions, or HTTP requests, from every second to once a year ([Supabase — Cron](https://supabase.com/docs/guides/cron)).

### Options

1. **Precompute at dispatch, off the request path.** Fire the route fetch in `after()` or a queue job when the order becomes `ready`, and never block OTP on it. Cost: small reorder. Risk: a rider could confirm pickup before the polyline exists; the tracker already has a straight-line fallback, so this is acceptable.
2. **Queue the fetch.** Insert an order id into a Supabase Queue and let a worker (Edge Function or cron) fetch and store. Cost: one queue + worker. Risk: new infrastructure; but it is hosted Supabase, no Docker.
3. **Cache by (restaurant, drop) with a TTL.** Repeat customers reuse a route. Cost: small. Risk: stale after road changes; TTL bounds it.
4. **Shorten the timeout to 3-4s and fall back.** The straight-line ETA already exists. Cost: one constant. Risk: more fallback ETAs, slightly less accurate.
5. **Parallelize the per-stop fetches** (batched orders) so two stops cost one round trip in wall time. Cost: small.

### Recommendation (cost, risk, what to measure)

Make the route fetch **never block OTP**: precompute when the order becomes `ready` (or at dispatch) and, if it is still missing at OTP, return success and fetch asynchronously with the existing fallback. Start with option 1 + 5; add the queue only if the async work proves unreliable on serverless. Cost: low. Risk: briefly missing polyline; the tracker degrades to straight-line ETA, which is already a designed fallback. Measure: p95 OTP confirm, p95 dispatch, Google error rate, % of pickups with a stored polyline at confirm time, and the fallback-ETA rate.

### Sources

- [Google — Method: computeRoutes](https://developers.google.com/maps/documentation/routes/reference/rest/v2/TopLevel/computeRoutes) — mandatory field mask; wildcard discouraged; `routingPreference` allowed only for `DRIVE`/`TWO_WHEELER`; long latency can surface as an error. No numeric SLA.
- [Supabase — Queues](https://supabase.com/docs/guides/queues) — built on `pgmq`; guaranteed delivery within a visibility window.
- [Supabase — Cron](https://supabase.com/docs/guides/cron) — `pg_cron`; SQL/functions/HTTP; every second to once a year.
- Repo: `src/app/actions/riderActions.server.ts`, `src/app/actions/ownerActions.ts`, `src/lib/googleRoutes.ts`, `src/lib/orderRoute.ts`.

### What to verify in this repo

1. Whether `ensureOrderRoutePolyline` is called anywhere else on a hot path (grep all call sites).
2. Whether `dispatchOrder` and `verifyRiderPickupCode` are the only two blocking callers.
3. The real p95 of the Google call in production logs; the 8s timeout is a ceiling, not a typical value.
4. Whether the tracker's fallback ETA is acceptable to the owner during the gap (it is already used in `riderLocationWrite`).
5. Whether a queue worker can run on the current hosting without new infra (hosted Supabase only; no Docker per `MEMORY.md`).

---

## Item 9 — The ratings dashboard dumps raw data (issue #113)

### Current behavior (repo evidence)

- `src/app/actions/ratingActions.ts`:
  - `getDishRatingSummary` (customer) pages `dish_ratings` in chunks of `RATINGS_PAGE_SIZE = 1000`, up to `MAX_RATING_PAGES = 100`, i.e. up to **100,000 rows per call**, and aggregates in JS.
  - `getDishRatingBreakdown` (admin, auth-guarded) does the same 100k scan and returns, per dish, the aggregate plus the **3 most recent raw comments**.
  - `DEFAULT_RATING_THRESHOLD = 3` (from `restaurant_settings.rating_display_threshold`).
  - Comments are sanitized (`<`, `>`, `&` replaced) and capped at 500 chars.
- `src/components/admin/DishRatingsPanel.tsx` shows the threshold input, average + count, and the raw comments.
- `src/app/admin/menu/page.tsx` is `force-dynamic` and calls `getDishRatingBreakdown()` in parallel with the menu/category queries on **every** render. `src/app/admin/ratings/page.tsx` redirects to `/admin/menu#ratings`.
- Order eligibility: only delivered, non-refunded orders can rate (per the action's guards).
- There is no recency weighting, no rating distribution, no moderation queue, and no "view all comments" path.

**What first-party sources actually say.**

- Uber Eats merchant help: the rating is an "average customer rating, weighted" over the "past 90 days", and only "ratings submitted from completed orders" count ([Uber Help — How is the "Ratings" metric calculated](https://help.uber.com/merchants-and-restaurants/article/how-is-the-ratings-metric-calculated?nodeId=b402aeae-a7f5-49be-b456-2491dadc434f)). The page does **not** state a minimum number of ratings; do not claim one.
- Zomato's public policies page timed out at research time; its rating formula is not publicly documented `[unverified]`. Do not present a Zomato formula as fact.

### Options

1. **Aggregate in SQL.** Add a `dish_rating_stats` table or a `get_dish_rating_stats()` RPC that returns avg, count, 1-5 distribution, last_30d/last_90d averages, and `last_rated_at`, updated by trigger or scheduled refresh. Cost: one additive migration + two action rewrites. Risk: low; migration must be template-neutral.
2. **Show aggregates, not a raw feed.** Owner panel: average, count, distribution, trend, lowest-rated dishes, and a "view recent comments" drill-down with pagination. Cost: UI work. Risk: none.
3. **Recency-weighted score.** Keep the lifetime average and add a 90-day weighted average as the primary "recent" signal. Cost: small SQL/math. Risk: owner confusion if two numbers are shown without labels.
4. **Moderation and privacy.** Only show comments behind a click, paginate, strip PII, and add a hide/flag action. Cost: small. Risk: none.
5. **Minimum count for public display.** A product choice; no first-party source supports a specific number. If used, label it as a product rule, not industry practice.

### Recommendation (cost, risk, what to measure)

P0: replace the 100k JS scan with a SQL aggregate — this fixes both the admin page cost and the customer call. P1: redesign the panel around aggregates (average, count, distribution, 90-day trend, lowest-rated dishes) and move raw comments behind pagination/moderation. P2: add a recency-weighted 90-day score, clearly labeled. Cost: 1 migration + 2 actions + 1 panel; risk low (additive, no money/auth). Do not copy a competitor formula; use the documented, explainable version.

Measure: admin menu TTFB and rows scanned, customer home latency, rating freshness, owner panel usage (drill-down vs top-level), and the number of comments seen per session.

### Sources

- [Uber Help — How is the "Ratings" metric calculated](https://help.uber.com/merchants-and-restaurants/article/how-is-the-ratings-metric-calculated?nodeId=b402aeae-a7f5-49be-b456-2491dadc434f) — weighted average, past 90 days, completed orders only.
- [Zomato — Guidelines and Policies](https://www.zomato.com/policies) — not reachable at research time; formula not publicly documented `[unverified]`.
- Repo: `src/app/actions/ratingActions.ts`, `src/components/admin/DishRatingsPanel.tsx`, `src/app/admin/menu/page.tsx`, `src/app/admin/ratings/page.tsx`.

### What to verify in this repo

1. How many `dish_ratings` rows exist today (the 100k ceiling may be far away, but the scan still grows).
2. Whether `getDishRatingSummary` is called on the customer home/hot path (`src/hooks/useDishRatings.ts`) and how often it re-runs.
3. Whether ratings are unique per order per dish (upsert) or can be duplicated.
4. Whether the panel's threshold is the only display gate, or whether a minimum count is also needed.
5. Whether comments can contain customer identity or other PII before showing them to owners.

---

## Item 10 — Rider location appears stuck (no single issue; adjacent #9/#10)

### Current behavior (repo evidence)

**Client cadence.**

- `src/hooks/useBackgroundLocation.ts` starts the native service with `intervalMillis: 10000`, `distanceFilterMeters: 25`, `stationaryHeartbeatMillis: 60000`. The web fallback uploads at most every 10s and only after moving ≥ 25m (`MIN_MOVE_KM = 0.025`), with `enableHighAccuracy: true` and a 10s geolocation timeout.
- `android/.../LocationSyncService.java` builds a `PRIORITY_HIGH_ACCURACY` request with interval = 10s, `setMinUpdateIntervalMillis(interval)`, `setMinUpdateDistanceMeters(25)`, `setWaitForAccurateLocation(false)`. It does **not** set `setMaxUpdateDelayMillis`, so batching stays at the default 0 (docs: 0 means "no batching allowed") ([Android — LocationRequest.Builder](https://developer.android.com/reference/android/location/LocationRequest.Builder)).
- A separate heartbeat request runs every 60s with no distance filter, so a parked rider should still upload once a minute. The service keeps running on task removal.

**Server guard.**

- `src/lib/riderLocationWrite.ts` computes `elapsedHours = (Date.now() - Date.parse(location_updated_at)) / 3_600_000` and rejects anything above `MAX_RIDER_SPEED_KMH = 120`; when elapsed ≤ 0 it rejects movement above `ZERO_ELAPSED_TOLERANCE_KM = 0.05`. A rejected ping writes nothing.
- `location_updated_at` is stamped by a DB trigger with `now()` (`supabase/migrations/20261012020000_rider_location_updated_at_db_clock.sql`), so the comparison mixes the **app server's wall clock** with the **database's wall clock**.
- `docs/adr/0001-tracker-behavior-during-velocity-guard-freeze.md` records that reject-without-write is intentional anti-fraud behavior; the client shows "Recalibrating position" at 90s fix age.
- Android documents that `Location.getElapsedRealtimeNanos()` is "guaranteed to be monotonic" and should be used to order/compare fixes, while `getTime()` "can jump forwards or backwards unpredictably" ([Android — Location#getElapsedRealtimeNanos](https://developer.android.com/reference/android/location/Location#getElapsedRealtimeNanos())).
- Android 14+ requires the `location` foreground-service type, `FOREGROUND_SERVICE_LOCATION`, and coarse/fine location; starting it from the background needs `ACCESS_BACKGROUND_LOCATION` ([Android — Foreground service types](https://developer.android.com/develop/background-work/services/fgs/service-types)).

**Why it can look stuck.**

1. **Clock mixing.** If the app server's clock and the DB clock disagree (this repo's memory notes a DB clock offset), `Date.now() - DB stamp` can be wrong in either direction. A too-small elapsed makes legitimate movement look impossible; a too-large one hides a jump.
2. **Distance gate.** A rider moving less than 25m between fixes is intentionally silent; with 10s cadence that is ~9 km/h. Slow movement or GPS jitter can produce long gaps that look frozen.
3. **Doze/background throttling.** A foreground service is the correct tool, but OEM battery managers can still delay it; the 60s heartbeat is the only guaranteed-looking signal.
4. **Rejected pings leave the old position.** The UI keeps showing the last accepted fix, with no reason visible to the owner.
5. **Simulation apps** may produce mock fixes (`Location.isMock()`), and the server has no mock handling.

### Options

1. **Use one clock for speed math.** Send the fix's monotonic `elapsedRealtimeNanos` (or an age) with the upload; compute speed from the client's monotonic delta and the server's receipt time. Keep DB `now()` for display stamps only. Cost: API + RPC change, medium risk.
2. **Server `db_now()` comparison.** If the app servers are NTP-synced, compare against `db_now()` instead of mixing clocks; simplest partial fix. Cost: small.
3. **Return a rejection reason.** Return 409 with `{ reason, lastAcceptedAt }` instead of a bare failure, and surface "position not updating — recalibrating" to the owner/rider. Cost: small.
4. **Tune the gate.** Keep 120 km/h but allow a jitter tolerance and a minimum elapsed floor (e.g. treat < 2s as "use distance tolerance"), instead of the current zero/negative branch.
5. **Cadence.** Keep 10s/25m moving and 60s heartbeat; explicitly set `setMaxUpdateDelayMillis(0)` for clarity, and verify the heartbeat fires under Doze on the target OEM.
6. **Tracker honesty.** Show "last updated Xs ago" and a stale badge instead of a frozen pin (adjacent #6/S4).

### Recommendation (cost, risk, what to measure)

Fix the clock model first: compute speed from the client's monotonic fix time + server receipt time, or at minimum compare against `db_now()`. Then add rejection telemetry and a 409 so the UI can explain a stale pin. Keep the anti-fraud reject-without-write semantics from ADR 0001 — do not "fix" it by accepting impossible jumps. Cost: medium (API + RPC + client field); risk: touches tracking, not money/auth. Measure: rejected-ping rate by reason, p95 gap between accepted fixes, % of trips with a >60s gap, stale-pin rate, and the clock delta between app server and DB at request time.

### Sources

- [Android — Location#getElapsedRealtimeNanos](https://developer.android.com/reference/android/location/Location#getElapsedRealtimeNanos()) — monotonic; `getTime()` not monotonic; use elapsed realtime to order/compare.
- [Android — LocationRequest.Builder](https://developer.android.com/reference/android/location/LocationRequest.Builder) — `setIntervalMillis` vs `setMinUpdateIntervalMillis`, `setMinUpdateDistanceMeters`, `setMaxUpdateDelayMillis` (0 = no batching).
- [Android — Foreground service types](https://developer.android.com/develop/background-work/services/fgs/service-types) — `location` type, permissions, background-start restriction.
- Repo: `src/hooks/useBackgroundLocation.ts`, `android/app/src/main/java/com/resto/rider/locationsync/LocationSyncService.java`, `src/lib/riderLocationWrite.ts`, `src/app/api/rider/location/route.ts`, `supabase/migrations/20261012020000_rider_location_updated_at_db_clock.sql`, `docs/adr/0001-tracker-behavior-during-velocity-guard-freeze.md`.

### What to verify in this repo

1. The actual app-server↔DB clock delta in production (the guard uses both clocks).
2. How many pings are rejected, and for which reason, in the last week (add telemetry if absent).
3. Whether the 60s heartbeat is actually arriving while parked on the target device/OEM.
4. Whether the rider app requests `ACCESS_BACKGROUND_LOCATION` and the `location` FGS type on Android 14+.
5. Whether the tracker UI shows a stale/age state or just the last pin.
6. Whether the observed "stuck" case was a simulation app producing mock fixes; `Location.isMock()` is available.

---

## Priority order

Ordered by user-visible harm × cost to fix. Each row should become its own ticket/session per the repo's one-ticket-per-session rule.

1. **Item 3 — refund webhook subscription (#109).** Config-only, fixes the most trust-damaging symptom. Then the `refunded_amount` write (money change, needs approval).
2. **Item 6a — rider bell (#110).** Likely no native tokens and/or fire-and-forget push; diagnose first, then `after()`/notification+data.
3. **Item 10 — tracking clock model.** Correctness of the live map; medium code, no money.
4. **Item 9 — ratings aggregate (#113).** Removes a 100k-row scan from a `force-dynamic` admin page and gives the owner a usable signal.
5. **Item 8 — OTP/dispatch wait.** Small reorder with a clear latency win; keep the straight-line fallback.
6. **Item 5 — slow load.** Measurement pass first; only then cache/de-force-dynamic the confirmed offenders.
7. **Item 7 — batching gates (#112).** Shadow-mode first; the owner must accept the batch-rate trade.
8. **Item 4 — order-number label.** Copy-only, lowest risk.
9. **Item 6b (#111, owner bell keeps ringing offline).** Out of scope here but adjacent to 6a; do not conflate.

---

## Sources checked / not found

**Reached and used**

- [Razorpay — Refunds](https://razorpay.com/docs/payments/refunds/)
- [Razorpay — Refunds Webhook Events](https://razorpay.com/docs/webhooks/refunds)
- [Razorpay — Webhooks Best Practices](https://razorpay.com/docs/webhooks/best-practices)
- [Uber — Everything you need to know about triple batching](https://www.uber.com/nz/en/blog/triple-batching-for-restaurants)
- [Uber Help — How is the "Ratings" metric calculated](https://help.uber.com/merchants-and-restaurants/article/how-is-the-ratings-metric-calculated?nodeId=b402aeae-a7f5-49be-b456-2491dadc434f)
- [Capacitor — Push Notifications](https://capacitorjs.com/docs/apis/push-notifications)
- [Firebase — Receive messages in an Android app](https://firebase.google.com/docs/cloud-messaging/android/receive)
- [Android — LocationRequest.Builder](https://developer.android.com/reference/android/location/LocationRequest.Builder)
- [Android — Location](https://developer.android.com/reference/android/location/Location) (elapsed realtime vs wall clock)
- [Android — Foreground service types](https://developer.android.com/develop/background-work/services/fgs/service-types)
- [Next.js — staleTimes](https://nextjs.org/docs/app/api-reference/config/next-config-js/staleTimes)
- [Next.js — loading.js](https://nextjs.org/docs/app/api-reference/file-conventions/loading)
- [Next.js — CLI](https://nextjs.org/docs/app/api-reference/cli/next)
- [Next.js — after](https://nextjs.org/docs/app/api-reference/functions/after)
- [Supabase — Connection pooling and limits](https://supabase.com/docs/guides/database/connecting-to-postgres/pooling-and-limits)
- [Supabase — Queues](https://supabase.com/docs/guides/queues)
- [Supabase — Cron](https://supabase.com/docs/guides/cron)
- [Google — Method: computeRoutes](https://developers.google.com/maps/documentation/routes/reference/rest/v2/TopLevel/computeRoutes)

**Not reachable / not found**

- `https://razorpay.com/docs/payments/refunds/status/` returned HTTP 404; the refund lifecycle was taken from the Refunds page instead.
- `https://bytes.swiggy.com/assignment-routing-optimization-for-swiggy-instamart-delivery-part-i-2e8fb3115463` timed out (ETIMEDOUT); no Swiggy claim is used. No first-party Swiggy batching threshold was obtained.
- `https://www.zomato.com/policies` timed out; Zomato's rating formula is not publicly documented here `[unverified]`.
- No first-party numeric batching threshold (minimum distance or added-time cap) was found from Uber, Swiggy, or Google. The 10-minute rule is this repo's own.
- Uber's ratings help page does not state a minimum number of ratings; any "minimum 10" claim is `[unverified]`.
- Google Routes documents no numeric latency SLA or timeout `[unverified]`; the repo's 8s abort is a local choice.
- Vercel cron-frequency limits by plan were not checked `[unverified]`.
- Live-DB observations in this note (webhook event types, push subscription counts, NULL `refunded_amount`, `refund_processing` age) come from the owner report or prior investigation, not from queries run in this pass. Re-run them before acting.

**Repo rules that constrain these recommendations**

- No Docker/local DB: Supabase Queues/Cron and hosted migrations are compatible; do not propose `supabase start` or a local Postgres.
- Money/auth approval: the `refunded_amount` write in Item 3 touches a money field and needs explicit approval plus output+DB assertions, not mock-only tests.
- Template-drift gates: the rating-stats migration and any batching threshold must stay restaurant-neutral; dish/order prefix data stays in `restaurant_profile`/env.
- One ticket per session: the priority list is deliberately split; do not batch Items 3, 5, and 9 into one change.

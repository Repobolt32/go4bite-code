# Issues #5 and #6 — Page load time vs rider bell latency

Date: 2026-12-17
Scope: `review-testing.md` items #5 ("Pages take a very long time to load") and #6 ("Rider new-order bell rings late"), plus the owner's hypothesis that they share one root cause ("page is slow, so the bell rings late").
Method: read-only repo inspection (files read, line numbers taken from the working tree on 2026-12-17), `gh issue view` (read-only), local Next.js 16.4.6 docs in `node_modules/next/dist/docs/`, `context7` MCP docs queries (`/vercel/next.js`, `/websites/supabase`), Tavily extract / WebFetch on primary-source docs, and read-only unauthenticated GET timing against `https://go4bite.vercel.app`. No source, config, test, migration, issue, or DB was changed in this pass.
Rule: every checkable claim carries a source tag — `[repo: path:line]`, `[local docs: path]`, `[context7: library]`, `[web: URL — title]`, or `[gh: issue #N]`. Anything I could not verify is tagged `[unverified]`.

---

## Verdict

**Independent root causes with limited shared infrastructure — not the same problem.** The owner's hypothesis ("page is slow, so the bell rings late") is **not supported** as the primary cause: the rider-bell path does not wait on any page render.

### Issue #5 — page load slowness (causal chain)

1. User requests a route. Vercel serves it from `bom1` (`[repo: vercel.json:3-5]`; live response header `X-Vercel-Id: bom1::bom1::…`, observed 2026-12-17).
2. 14 of 24 `page.tsx` files still export `dynamic = 'force-dynamic'` (`[repo: grep across src/app/**/page.tsx; e.g. src/app/page.tsx:6, src/app/admin/orders/page.tsx:10, src/app/admin/menu/page.tsx:8, src/app/checkout/page.tsx:5]`), so those renders run per request. `admin/login/layout.tsx:3` also declares it.
3. Each admin page then performs a serial auth check that reads cookies and a DB row (`requireAdminSession` → `verifyAdminSession` → `getAdminTokenVersion()` query on `admin_session_state`) (`[repo: src/app/admin/orders/page.tsx:17, src/lib/adminGuard.ts, src/lib/auth.ts:88-106, src/lib/auth.ts:41-53]`), then its data queries. `/admin/orders` does auth → orders → `app_settings` serially (`[repo: src/app/admin/orders/page.tsx:17,30-63]`). `/admin/menu` calls `getDishRatingBreakdown()`, which pages `dish_ratings` in 1,000-row chunks up to 100 pages (100,000 rows) and aggregates in JS (`[repo: src/app/admin/menu/page.tsx:21, src/app/actions/ratingActions.ts:21-22,172,212]` — this is issue #113).
4. The client then downloads/hydrates the route bundle. Prior perf work already landed `staleTimes` (`dynamic: 30`, `static: 180`), `optimizePackageImports: ['framer-motion']`, AVIF/WebP, dynamic Maps, skeletons, and a cached home menu (`[repo: next.config.ts:70-75,101-102; src/lib/homeMenu.ts:66-72; commit 17be5e7]`), but the de-`force-dynamic` item (T5.1) was explicitly gated, not done (`[repo: docs/plans/2026-11-06-performance-page-load-navigation-VERIFICATION-REPORT.md:56-57,90]`).
5. Public first-byte measurements from this machine (unauthenticated, 2026-12-17) show typical TTFB ~0.22–0.7 s, with tail spikes up to 4–14 s that also hit static `/privacy` and `/manifest.webmanifest` — so the tail is at least partly network/path variance, not app rendering (`[measured: see "Read-only live timing sample" below]`). No authenticated admin measurement was taken, and no page-level trace exists yet (`[repo: todo.md:24-30]`).

The complaint is not yet localized to a surface (customer menu, owner admin, or rider APK) or a phase (TTFB, server render/DB, hydration, or APK cold start). Existing `useReportWebVitals` only `console.log`s in the browser; nothing ships the metrics anywhere (`[repo: src/app/web-vitals.tsx:24-27,41-43]`).

### Issue #6 — rider bell latency (causal chain)

1. Owner taps Accept (`[repo: src/components/owner/OwnerDashboardClient.tsx:206-220]`). `acceptOrder` runs `verifyAdminSession` (cookies + DB read), fetches the order, fetches `restaurant_settings`, updates `orders` to `order_status: 'preparing'` with `accepted_at`, mints a pickup code (count + upsert), calls `revalidatePath` three times, and only then calls `void notifyRidersOfOrder(orderId)` (`[repo: src/app/actions/ownerActions.ts:87-182]`).
2. `notifyRidersOfOrder` is **fire-and-forget** (`void … .catch(...)`) at all three call sites: `acceptOrder` (`ownerActions.ts:181`), `markFoodReady` (`ownerActions.ts:223`), and `updateOrderStatus` for `preparing`/`ready` (`adminActions.ts:303`). Next.js `after()` is **not** used there; it is only imported/used in `orderActions.ts:4,49-64` for the WhatsApp outbox.
3. `notifyRidersOfOrder` itself does sequential work: select the order, select all `push_subscriptions`, then for native rows sign an OAuth JWT, exchange it for an FCM access token, and POST to FCM HTTP v1; web rows call `web-push` (`[repo: src/lib/riderPush.ts:13-43,57-77,89-114,125-139]`). Because the caller does not await it and does not use `after()`/`waitUntil`, a serverless invocation can finish/freeze before those fetches complete (`[local docs: node_modules/next/dist/docs/01-app/03-api-reference/04-functions/after.md — waitUntil/section "Reference: supporting after for serverless platforms"; context7: /vercel/next.js — after/background-jobs: best-effort, not retried, stops at maxDuration]`). This makes the notification late or lost, not the page.
4. Native payload is already correct for a killed/background app: `notification` + `data` + `android.priority: 'high'` + `channel_id: 'default'` + collapse `tag` (`[repo: src/lib/riderPush.ts:96-110]`). FCM documents high priority as the delivery option for time-sensitive, user-visible messages such as food-delivery updates (`[web: https://firebase.google.com/docs/cloud-messaging/android-message-priority — Android message priority]`).
5. Native token registration is gated by `process.env.NEXT_PUBLIC_NATIVE_PUSH_ENABLED === 'true'` (`[repo: src/hooks/usePushRegistration.ts:42-56]`). The APK loads the **remote hosted** Next.js app via `server.url` (`[repo: capacitor.config.ts:4,30-31]`), so this `NEXT_PUBLIC_*` value is inlined into the hosted build (Vercel), not the Android build. The Android build also applies the Google Services plugin only if `android/app/google-services.json` exists (`[repo: android/app/build.gradle:48-56]`); that file is absent in this checkout (`[measured: ls android/app/google-services.json → No such file]`). A prior pass observed **0 native** rows in `push_subscriptions` (`[repo: todo.md:68; docs/research/2026-12-13-owner-report-item-solutions.md:174]`), not re-queried here.
6. If the rider app is in the foreground (web or WebView), the **in-app offer bell** is `OrderBroadcast`, which polls `getOffersForRider` every **30 s** and skips while `document.hidden` (`[repo: src/components/rider/OrderBroadcast.tsx:78-102,104-118]`). The rider dashboard's 10 s interval refreshes dashboard data (`getRiderDashboardData`: active orders, stats, returns, penalties), **not** offers (`[repo: src/app/rider/dashboard/page.tsx:223-274,324-338; src/app/actions/riderActions.server.ts:1151-1219]`). So the foreground bell floor is **30 s**, not 10 s.
7. Push receipt path on the device is independent of page rendering; a foregrounded app gets the FCM notification/data via the plugin, a backgrounded/killed app gets the tray notification from the `notification` block (`[web: https://firebase.google.com/docs/cloud-messaging/android/receive — Receive messages in an Android app; https://capacitorjs.com/docs/apis/push-notifications — @capacitor/push-notifications]`). The hook registers only `registration` and `registrationError` listeners — no `pushNotificationReceived` or `pushNotificationActionPerformed` listener exists in the repo (`[repo: src/hooks/usePushRegistration.ts:46-56; grep found no other PushNotifications listener]`).

### Where they overlap (small, not causal)

- Shared infrastructure: both wait on Supabase over the network from Vercel `bom1` (`[repo: vercel.json:3-5]`), and both can pay serverless cold-start / invocation overhead. A slow `acceptOrder` delays the start of the push send by its own DB work (several queries + mint code + revalidate), but that is the action path, not page load.
- Shared "waiting" symptom: a slow admin page delays the owner getting to the Accept button (human step), and a slow rider app cold start delays `OrderBroadcast` mounting so a subsequent offer shows later. Neither is the cause of the post-accept notification delay.
- Different fixes, different measurements, different tickets: #5 needs a measurement pass on page TTFB/render/hydration; #6 needs native-token verification, `after()`/queue for the push send, and/or a faster foreground offer signal. Do not fold them into one change.

---

## Issue #110 correction (must be fixed on the GitHub issue)

`review-testing.md:10` says #110 "needs correction: 30 s poll, env flag is hosting build". Both corrections are confirmed by the code:

| #110 body/comment says | Repo says |
|---|---|
| "The in-app bell polls every 10 s … 10 s is the floor for a foregrounded web/PWA rider" (`[gh: issue #110 body]`) | The **offer bell** is `OrderBroadcast`: `setInterval(..., 30000)` and skips when `document.hidden` (`[repo: src/components/rider/OrderBroadcast.tsx:78-102]`). The 10 s interval refreshes `getRiderDashboardData` (active orders/stats/returns/penalties), not offers (`[repo: src/app/rider/dashboard/page.tsx:223-274,324-338]`). Foreground offer-bell floor = 30 s + poll duration. |
| "No change to … the 10 s poll" (`[gh: issue #110 acceptance criteria]`) | Should refer to the **30 s offer poll** in `OrderBroadcast.tsx`, not the 10 s dashboard refresh poll. |
| Native payload was data-only (earlier comment, already corrected on the issue) | Already `notification` + `data` + `android.priority: 'high'` (`[repo: src/lib/riderPush.ts:96-110]`). |
| Env gate `NEXT_PUBLIC_NATIVE_PUSH_ENABLED` must be checked | Confirmed at `[repo: src/hooks/usePushRegistration.ts:45]`; because the APK loads `server.url` remotely (`[repo: capacitor.config.ts:30-31]`), the flag lives in the **hosted (Vercel) build**, not the APK JS bundle. |
| "a diagnostic test proves a native token is stored" | Still `[unverified live]`: last recorded observation is 0 native rows (`[repo: todo.md:68]`), not re-queried here. Also `android/app/google-services.json` is absent locally. |

---

## Repo evidence table

All rows verified by reading the working tree on 2026-12-17.

| Area | Evidence | What it proves |
|---|---|---|
| Next version | `package.json:62` `"next": "^16.4.6"`; `node_modules/next/package.json` version `16.4.6` | Docs used are the installed 16.4.6 docs. |
| Push payload (native) | `src/lib/riderPush.ts:89-114` | FCM HTTP v1 POST; `notification` + `data` (`orderId`, `route`) + `android.priority: 'high'`, `channel_id: 'default'`, `tag: order-<id>`. Dead token on 404/410. |
| Push fan-out | `src/lib/riderPush.ts:57-77` | Loads order, loads **all** `push_subscriptions`, `Promise.all(deliverToSubscription)`; catches errors. |
| FCM auth chain | `src/lib/riderPush.ts:13-43` | Module-cached access token; cold start does JWT sign + OAuth token POST before FCM send. |
| Push call sites (fire-and-forget) | `src/app/actions/ownerActions.ts:181,223`; `src/app/actions/adminActions.ts:303` | All three use `void notifyRidersOfOrder(orderId).catch(...)`; none uses `after()`. |
| Existing `after()` usage | `src/app/actions/orderActions.ts:4,49-64` | `after` is already imported and used for the WhatsApp outbox; precedent exists. |
| Native registration gate | `src/hooks/usePushRegistration.ts:38-57` | Native branch returns unless `NEXT_PUBLIC_NATIVE_PUSH_ENABLED === 'true'`; registers only `registration`/`registrationError` listeners. |
| Rider offer bell poll | `src/components/rider/OrderBroadcast.tsx:78-124` | 30 s `setInterval` calling `getOffersForRider`; hidden-tab skip and visibility catch-up. |
| Offers action | `src/app/actions/riderActions.server.ts:1247-1430` | `verifyRiderToken` (DB read of rider), rider row fetch, active orders, candidate orders (`status in preparing,ready`, `rider_id null`), rejections; batch gate may call Google matrix when one active order. |
| Rider dashboard refresh poll | `src/app/rider/dashboard/page.tsx:223-274,324-361` | 10 s poll of `getRiderDashboardData` when visible; resume refetch; not the offer bell. |
| Rider dashboard is client-rendered | `src/app/rider/dashboard/page.tsx:1` (`'use client'`) | Page shell does not server-render data; session + data come from server actions after hydration. |
| Rider dashboard data action | `src/app/actions/riderActions.server.ts:1151-1219` | Token verify (6 s timeout) then 4 parallel reads: stats, active orders, pending returns, penalties. |
| Owner accept action | `src/app/actions/ownerActions.ts:87-182` | Auth → order select → settings select → order update (`preparing`, `accepted_at`) → mint pickup code → 3× `revalidatePath` → `void notifyRidersOfOrder`. No Google call on accept click (BUG-060, lines 129-146). |
| Owner dashboard accept/poll | `src/components/owner/OwnerDashboardClient.tsx:167-199,206-220` | 15 s poll gated on `document.hidden`; visibility refresh; Accept calls `acceptOrder`. |
| Admin layout (owner bell, #111) | `src/app/admin/layout.tsx:150-243,253-299` | Client layout; 15 s poll of `getConfirmedOrders`/`getTodayCancelledOrders`; offline/hidden gating; not the rider path. |
| Capacitor config | `capacitor.config.ts:4,30-31` | APK loads `CAPACITOR_SERVER_URL` as remote `server.url`; no push `presentationOptions` configured. |
| Android FCM build | `android/app/build.gradle:48-56` | `google-services` plugin applied only when `google-services.json` exists; `android/app/google-services.json` absent in this checkout. |
| Env docs | `.env.example:120`; `docs/DEPLOYMENT.md:56`; `scripts/lib/clone-lib.mjs:181-186` | `NEXT_PUBLIC_NATIVE_PUSH_ENABLED`, `FCM_*`, `VAPID_*` are listed as optional push env. |
| `force-dynamic` pages | 14 `page.tsx` files: `admin/{cancelled-orders,menu,offers,orders,plan,reports,riders,settings,settlements}`, `checkout`, `checkout/success`, `/`, `rider`, `setup`; plus `admin/login/layout.tsx:3` | Still per-request rendering after prior perf work. |
| Loading boundaries | 12 `loading.tsx` files: root, `checkout`, `track`, and nine `admin/*` routes | Skeletons exist for admin routes and customer root/checkout/track; no `rider/dashboard/loading.tsx`. |
| Root layout | `src/app/layout.tsx:26-39` | No cookies/headers/runtime data read; does not block `loading.tsx`. |
| Admin layout | `src/app/admin/layout.tsx:1` (`'use client'`) | Client-only layout, so not a server runtime-data blocker for `loading.tsx`. |
| Admin auth read | `src/lib/auth.ts:88-106,41-53`; `src/lib/adminGuard.ts` | Every admin page's `requireAdminSession()` reads cookies and queries `admin_session_state` (`token_version`) before rendering. |
| Admin orders page | `src/app/admin/orders/page.tsx:10,17,30-63` | `force-dynamic`; serial auth → orders (limit 50) → `app_settings`. |
| Admin menu page | `src/app/admin/menu/page.tsx:8,11,21-27` | `force-dynamic`; calls `getDishRatingBreakdown()` every render. |
| Ratings scan | `src/app/actions/ratingActions.ts:21-22,172,212` | Up to 100 × 1,000 rows scanned in JS per call (issue #113). |
| Home menu cache | `src/lib/homeMenu.ts:66-72`; `src/app/page.tsx:6,15-17` | Home page `force-dynamic` but streams `HomeClient` behind `<Suspense>` and reads menu through `unstable_cache` (`revalidate: 60`, tag `menu`). |
| Client router cache | `next.config.ts:70-75` | `experimental.staleTimes: { dynamic: 30, static: 180 }`; `optimizePackageImports: ['framer-motion']`. |
| Images | `next.config.ts:101-102` | `formats: ['image/avif', 'image/webp']`. |
| Web vitals / nav marks | `src/app/web-vitals.tsx:17,24-27,41-43`; `src/lib/perf.ts` | LCP/INP/CLS/FCP/TTFB and nav transitions are logged to console only; not persisted. |
| Deployment region | `vercel.json:3-5`; `docs/DEPLOYMENT.md:11,89-90` | Functions pinned to `bom1`. |
| Supabase access | `src/lib/supabase.ts:20-38`; `src/lib/supabaseAdmin.ts:21-38` | Both use `@supabase/supabase-js` (PostgREST HTTP), not direct Postgres connections. |
| Realtime policy | `src/app/rider/dashboard/page.tsx:324`; `src/components/owner/OwnerDashboardClient.tsx:201`; `src/tests/unit/ui/realtimeGates.test.ts:19-61`; `supabase/migrations/20260919000001_orders_tracking_security_invoker.sql:3`; `20260919000004_revoke_anon_broad_grants.sql:15` | Repo chose polling because anon Realtime on orders/views was dead/blocked (BUG-021); a unit gate asserts polling remains primary. |
| Prior push observation | `todo.md:68`; `docs/research/2026-12-13-owner-report-item-solutions.md:174` | 0 native push subscriptions observed 2026-12-13; not re-queried. |
| Prior perf work | commit `17be5e7`; `docs/plans/2026-11-06-performance-page-load-navigation-VERIFICATION-REPORT.md:56-57,90` | P0/P1 landed; T5.1 de-`force-dynamic` gated. Perf E2E `src/tests/e2e/perf-navigation-prod.spec.ts` existed then but is **not in the tree now** — removed in `18841d1` and not restored by the E2E rebuild (`[repo: ls src/tests/e2e/]`). |
| Issue states | `[gh: issue #110]` OPEN, labels bug/ready-for-agent; `[gh: issue #111]` CLOSED; `[gh: issue #109]` OPEN; `[gh: issue #113]` OPEN | #6 rider side remains open; owner bell fix is merged. |

### Read-only live timing sample (2026-12-17, unauthenticated GET, `curl -w`)

Public routes only; no login, no Server Actions, no DB writes. TTFB in seconds:

| Route | Runs (TTFB) | Notes |
|---|---|---|
| `/` | 1.36, 0.70, 1.33, 0.38, 0.67, 0.27, 0.24, 0.25, 0.27, 0.27 | Dynamic; typical ~0.25–0.7 s with occasional ~1.3 s. |
| `/checkout` | 0.34, 0.54, 0.27 | Dynamic; ~0.3–0.5 s. |
| `/rider/login` | 2.09, 0.22, 0.45 | Client page; one ~2 s outlier. |
| `/admin/login` | 0.30, 2.53, 0.27, 0.89, 0.28, 0.99, 0.26 | Dynamic layout; spikes to ~2.5 s. |
| `/track` | 0.29, 3.99, 0.60 | Dynamic; one ~4 s spike. |
| `/privacy` | 0.85, 0.23, 14.13, 0.28, 0.25, 0.23, 0.54, 0.49, 0.23 | **Static-looking page also spiked to 14 s.** |
| `/manifest.webmanifest` | 1.52, 1.14, 0.22, 0.68, 4.85, 0.22 | **Static file spiked to 4.9 s.** |

Interpretation: the tail spikes hit static assets too, so they are not evidence of slow server rendering; they are consistent with network/edge-path variance from this machine. Authenticated admin routes (the suspected worst case) were **not** measured because no owner session was minted. `[measured; admin surface [unverified]]`

---

## Primary-source guidance

### Next.js 16.4.6 (installed)

- **`after()`** — `[local docs: node_modules/next/dist/docs/01-app/03-api-reference/04-functions/after.md]`; `[context7: /vercel/next.js — after]`. Schedules work after the response; usable in Server Components, Server Functions, Route Handlers, and Proxy; stable since v15.1.0. Runs for the platform's default/configured `maxDuration`. On serverless it uses `waitUntil(promise)` to extend the invocation until promises settle. Context7/canary docs add: **best-effort — not retried, not saved, lost if it throws, hits `maxDuration`, or the server/instance stops**; use a background job for work that must complete. `cookies()`/`headers()` are allowed inside `after` in Server Functions/Route Handlers, but not in Server Component `after`.
- **`staleTimes`** — `[local docs: node_modules/next/dist/docs/01-app/03-api-reference/05-config/01-next-config-js/staleTimes.md]`; `[web: https://nextjs.org/docs/app/api-reference/config/next-config-js/staleTimes.md — staleTimes (last updated 2026-12-15)]`. Experimental client router cache TTL; defaults `dynamic: 0`, `static: 5 min`; loading boundaries reusable for the `static` period. **Version nuance:** the current web doc carries the warning *"This feature is currently experimental and subject to change, it's not recommended for production"* and points to the stable alternative **Cache Components + `use cache` + `cacheLife`**; the installed 16.4.6 bundled doc marks it experimental but omits that sentence. Repo keeps `staleTimes` at `dynamic: 30, static: 180` (`[repo: next.config.ts:70-75]`).
- **`loading.js`** — `[local docs: node_modules/next/dist/docs/01-app/03-api-reference/03-file-conventions/loading.md]`. Wraps `page.js` in Suspense; fallback prefetched; **if the layout accesses uncached/runtime data (`cookies()`, `headers()`, uncached fetches), `loading.js` will not show a fallback for it — navigation blocks until the layout finishes**. In this repo, `src/app/layout.tsx` reads no runtime data and `src/app/admin/layout.tsx` is a client component, so those layouts do not block their loading boundaries.
- **`unstable_cache`** — `[local docs: node_modules/next/dist/docs/01-app/03-api-reference/04-functions/unstable_cache.md]`. Caches expensive non-fetch work across requests/deployments; cannot read `cookies()`/`headers()` inside the cached function; tag with `tags` and set `revalidate`. Next 16 docs note `use cache` replaces it for most cases, but `unstable_cache` is the option for data that must persist across deployments. Repo already uses it for home menu (`src/lib/homeMenu.ts:66-72`).
- **`revalidateTag` / `revalidatePath`** — `[local docs: node_modules/next/dist/docs/01-app/03-api-reference/04-functions/revalidateTag.md]`. `revalidateTag(tag, profile)` now takes a second argument (single-arg form deprecated); `{ expire: 0 }` forces blocking revalidation on next request; `profile="max"` gives stale-while-revalidate. Repo's `settingsActions.ts:93-94` already uses `{ expire: 0 }`.
- **`useReportWebVitals`** — `[local docs: node_modules/next/dist/docs/01-app/03-api-reference/04-functions/use-report-web-vitals.md]`. Client hook (`next/web-vitals`) reporting TTFB/FCP/LCP/CLS/INP with `value`, `rating`, `navigationType`, entries; must be used from a Client Component. Repo mounts `WebVitals` in the root layout but only logs to console (`[repo: src/app/web-vitals.tsx:24-27,41-43]`).

### Supabase

- **Connection pooling** — `[web: https://supabase.com/docs/guides/database/connecting-to-postgres — Connecting to Postgres]`. For direct Postgres clients from serverless, Supabase recommends the shared pooler in **transaction mode**; set pool size to 1, create the client at module scope, disable prepared statements in transaction mode (the shared pooler doesn't support them there). **Nuance for this repo:** the app uses `@supabase/supabase-js` (PostgREST HTTP), not direct Postgres (`[repo: src/lib/supabase.ts:20-38; src/lib/supabaseAdmin.ts:21-38]`), so pooler settings do not directly apply; the equivalent levers are project **region vs function region**, query count, indexes, and RPC aggregates.
- **Realtime Postgres Changes vs Broadcast** — `[context7: /websites/supabase — Realtime Postgres Changes / Scaling Postgres Changes; https://supabase.com/docs/guides/realtime/postgres-changes]`; `[web: https://supabase.com/docs/guides/realtime/subscribing-to-database-changes — Subscribing to Database Changes]`. Postgres Changes authorizes every event per subscriber and processes on a single thread; for scale Supabase recommends **Broadcast**, ideally with a Postgres trigger calling `realtime.broadcast_changes()` on a **private** channel with Realtime Authorization RLS policies. `[web: https://supabase.com/docs/guides/realtime/subscribing-to-database-changes — "We recommend using Broadcast for most use cases"]`. Repo constraint: anon Realtime on `orders`/views is blocked and polling is deliberate (BUG-021), with a unit gate asserting polling stays (`[repo: src/tests/unit/ui/realtimeGates.test.ts:19-61]`).

### FCM / push / Capacitor

- **Android message priority** — `[web: https://firebase.google.com/docs/cloud-messaging/android-message-priority — Android message priority]`. `high`: "FCM attempts to deliver high priority messages immediately, allowing FCM to wake a sleeping device"; Firebase explicitly names "food delivery updates" as a high-priority example. `normal` (default for data messages): delivery may be delayed in Doze. `[web: https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages — FCM REST v1 messages]`: `AndroidConfig.priority` enum `normal`/`high`; **`HIGH` is the default priority for notification messages**; `channel_id` must be created in the app or FCM falls back to the manifest default; `tag` replaces an existing notification with the same tag.
- **Receive behavior by app state** — `[web: https://firebase.google.com/docs/cloud-messaging/android/receive — Receive messages in an Android app]`. Foreground: notification, data, or both → `onMessageReceived` (for legacy `AndroidConfig`). Background: notification-only → system tray; data-only → `onMessageReceived`; **notification+data → notification in system tray, data in launch intent extras** (not `onMessageReceived`). The repo relies on the tray notification for a killed/backgrounded app and the `data` block for routing (`[repo: src/lib/riderPush.ts:99-108]`).
- **Capacitor push** — `[web: https://capacitorjs.com/docs/apis/push-notifications — @capacitor/push-notifications]`. Data-only notifications are supported, **but `pushNotificationReceived` is not called if the app has been killed**; a custom `FirebaseMessagingService` is needed for killed-state data handling. Android 13+ requires a runtime permission check/request. Foreground display is controlled by `presentationOptions` (`sound`, `alert`, `banner`, `list`, etc.; empty array suppresses). Repo's `capacitor.config.ts` sets no `presentationOptions` and registers no received/action listeners (`[repo: capacitor.config.ts:36-49; src/hooks/usePushRegistration.ts:46-56]`).
- **Vercel Functions** — `[web: https://vercel.com/docs/functions/functions-api-reference — Functions API Reference]`. `waitUntil()` extends the lifetime of a request handler for a promise; `after` is the recommended hook for work that must complete after response. The page notes work not wrapped in `waitUntil`/`after` can be lost after cancellation or when the execution context is reclaimed. `maxDuration` is route-segment config; the prior research cites Vercel limits (Hobby 300 s; Pro default 300 s / max 800 s) (`[repo: docs/research/2026-12-13-remaining-issues-solutions.md:58]`).

---

## Standard-practice options

### For #6 — rider bell latency

| Option | Cost | Risk | Expected effect |
|---|---|---|---|
| 1. Verify the native channel first: hosted build has `NEXT_PUBLIC_NATIVE_PUSH_ENABLED=true`; APK build included `google-services.json`; `push_subscriptions` has a `native` row; a test FCM send returns 200 and shows a tray notification | Diagnostic only | None | Decides whether this is a "no/late channel" problem or a pure latency problem; if there is no native row, nothing below helps. |
| 2. Replace the three `void notifyRidersOfOrder(...)` calls with `after(async () => { await notifyRidersOfOrder(orderId); })` (guard like `orderActions.ts:49-64`), or await the send before returning | Small (3 call sites) | `after` is best-effort: bounded by `maxDuration`, not retried; awaiting would add OAuth+FCM latency to the owner's accept response | Removes the serverless freeze/cutoff after the action returns; push starts immediately without slowing the response. |
| 3. Instrument accept → push scheduled → FCM/web-push response timestamps and per-subscription status | Small | Log volume | Names the real hop; gives p50/p95 accept→send and send→provider response. |
| 4. Add foreground push listeners (`pushNotificationReceived` / action performed) and on receipt trigger an immediate offer/dashboard refresh; keep polling as fallback | Small | Plugin foreground behavior depends on `presentationOptions`; needs device test | Removes most of the 30 s foreground bell delay for riders whose app is open. |
| 5. Shorten `OrderBroadcast` poll from 30 s to e.g. 10 s (or add Realtime Broadcast) | Small–medium | More `getOffersForRider` reads (each does token verify + several queries; may trigger batch matrix); Realtime needs private channel + auth/RLS and breaks the BUG-021 polling gate | Cuts foreground worst-case from 30 s to 10 s; does not help a killed/backgrounded app (push owns that). |
| 6. Durable outbox/queue (Supabase Queues `pgmq` or a `push_outbox` table drained by a worker/cron) | Medium | New infrastructure/worker; cron cadence on Vercel Hobby is once/day | Guaranteed delivery even if the invocation dies; overkill unless `after()` proves unreliable. |
| 7. Keep payload `notification` + `data` + `android.priority: 'high'`; add `pushNotificationActionPerformed` tap routing | Tiny | Tap handler needs testing on killed app | Preserves killed-app ringing; makes tapping open the rider dashboard/order. |

### For #5 — page load time

| Option | Cost | Risk | Expected effect |
|---|---|---|---|
| 1. Measure first: split by surface and phase (TTFB, server render/DB, hydration, APK cold start); collect Web Vitals instead of `console.log`; capture a HAR/DevTools trace | ~0.5 day | None | Prevents another speculative optimization round and identifies whether the tail is network, server, or client. |
| 2. Remove `force-dynamic` from read-heavy admin pages that are not money/live-state, and add `revalidatePath`/`revalidateTag` invalidation on mutations; or adopt `use cache` + `cacheLife` per route | 1–2 days | Stale order/money data if invalidation is missed; `staleTimes` is experimental and the current web doc warns against production use | Removes per-request render + DB round-trip on repeat visits. Keep checkout/orders dynamic unless invalidation is proven. |
| 3. Fix the known heavy admin data path: replace `getDishRatingBreakdown()`'s up-to-100k-row JS scan with a SQL aggregate RPC (issue #113) and avoid serial auth→query chains | Small–medium | Auth change needs approval per repo rules; migration must stay restaurant-neutral | Removes a large fixed cost from `/admin/menu` every render. |
| 4. Move slow secondary data (ratings summary, reports, badges) behind Suspense or fetch after first paint; keep `loading.tsx` skeletons on every heavy route | Small | Low | Improves perceived speed even before TTFB drops; current layout files do not block skeletons. |
| 5. Check infrastructure placement: Supabase project region vs Vercel `bom1`; use pooled/direct connection guidance only if a direct Postgres client is introduced; add indexes/RPCs for hot queries | Config + query review; region is not in repo | Region move needs dashboard/plan; DB changes need migration review | Cuts per-query RTT if regions differ; reduces DB work per page. |
| 6. Cache read-heavy, non-live data with `unstable_cache`/`use cache` tagged and invalidated on writes (as home menu already does) | Small per surface | Stale data if tags missed | Removes repeat DB RTTs; not a fix for first-load TTFB. |
| 7. Revisit `staleTimes` policy: keep `dynamic: 30` knowingly or migrate to Cache Components/`use cache` + `cacheLife` | Medium migration | Framework feature change; caching semantics | Only affects client-side navigations/back-forward, not initial page load. |

---

## Recommendation

**Treat #5 and #6 as separate tickets; do not link them as one root cause.**

For #6 (rider bell), in order:
1. Run the diagnostic: check the Vercel build env for `NEXT_PUBLIC_NATIVE_PUSH_ENABLED=true`, confirm `android/app/google-services.json` was present in the APK build, and read `push_subscriptions` platform counts (read-only). If native count is still 0, fix registration before anything else.
2. Replace the three fire-and-forget calls with `after()` (or an awaited send) and add timing logs around accept → send → FCM/web-push response. This directly addresses the only server-side "late" mechanism in the code.
3. Add foreground push receipt handling (refresh offers immediately) or shorten the offer poll; keep the 30 s poll as fallback. Do not confuse it with the 10 s dashboard refresh poll.
4. Keep the payload shape (`notification` + `data` + high priority) and add tap routing if missing.
5. Correct issue #110: 30 s offer poll (not 10 s), env flag is in the hosted build, and the "no change to the 10 s poll" criterion should be reworded.

For #5 (page load), in order:
1. Get one concrete sample from the owner: which surface (customer menu, owner admin, or rider APK), which page, hard refresh vs client navigation, and whether it reproduces on mobile data/Wi-Fi. Then run a measurement pass (TTFB/RSC timing, DevTools Performance/HAR, Web Vitals sink, authenticated admin timing).
2. Only after the pass, target the measured top offenders. Leading candidates from code, in order: `admin/menu` (100k-row ratings scan, #113), the `force-dynamic` admin pages with serial auth→query chains, any Supabase-region mismatch with `bom1`, and (for the APK) client boot/hydration rather than RSC.
3. Keep `loading.tsx`/Suspense and the existing perf work; do not redo it. Evaluate `staleTimes`' production warning if the route cache is being relied on for correctness.

**What to measure next**
- #6: accept timestamp, `notifyRidersOfOrder` start, FCM token-exchange time, FCM/web-push HTTP status + duration, on-device receive time (via `adb logcat`/native log for a killed app; JS listener only for foreground), tap→open time; frequency of foreground vs background at accept; `push_subscriptions` by platform; how often a rider receives an offer via push vs the 30 s poll.
- #5: per-route TTFB, server render duration, RSC payload size, LCP/INP/CLS/TTFB, nav click→content, split by customer/admin/rider and cold/warm; Supabase project region and slow-query logs; `next analyze` bundle output for admin routes; whether the owner's sample is from the hosted site, Electron, or the APK.

---

## Open questions / `[unverified]`

- Which surface #5 refers to (customer web, owner admin web, Electron, or rider APK) — not stated in `review-testing.md`; `todo.md:24-30` also records it as unlocalized.
- Live `push_subscriptions` platform counts; the 0-native observation is from 2026-12-13 (`todo.md:68`) and was not re-queried. `[unverified live]`
- Whether the hosted Vercel build sets `NEXT_PUBLIC_NATIVE_PUSH_ENABLED=true` (and whether `FCM_*` / `VAPID_*` are configured there). Local `.env` does not set the flag to `true`; that says nothing about Vercel. `[unverified]`
- Whether the shipped APK was built with `android/app/google-services.json` (the file is absent in this checkout; `build.gradle` silently skips the Google Services plugin without it). `[unverified]`
- Supabase project region relative to Vercel `bom1` (not in repo; `.env.example:50` uses an `ap-south-1` placeholder, which is an example, not the live project). `[unverified]`
- Actual authenticated admin page timings; only unauthenticated public pages were measured. The 4–14 s tail spikes also hit static files, so they are likely network/edge variance from this machine, not server render time. `[unverified]`
- Exact FCM device receive latency and end-to-end delivery receipts (FCM exposes no per-message delivery receipt API; killed-app receive time is not observable from the WebView). `[unverified]`
- Whether foreground push on the native WebView is actually displayed/forwarded with the current `capacitor.config.ts` (no `presentationOptions`, no `pushNotificationReceived` listener). `[unverified]`
- Vercel plan tier (affects `maxDuration` and cron cadence) — not checked. `[unverified]`
- Whether a custom Realtime/Broadcast design would be accepted given the BUG-021 polling gate and anon RLS lockdown. `[unverified]`

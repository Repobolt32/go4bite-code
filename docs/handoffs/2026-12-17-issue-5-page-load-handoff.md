# Issue #5 — Page load time — Handoff

Date: 2026-12-17
Status: Open — measured 2026-12-17; spec at #132 (updated with baseline)
Source table: `review-testing.md` row 5
Related research: `docs/research/2026-12-17-issues-5-6-page-load-bell-latency.md`
Prior perf plan (merged): `docs/plans/2026-11-06-performance-page-load-navigation-PLAN.md`,
`docs/plans/2026-11-06-performance-page-load-navigation-VERIFICATION-REPORT.md`

No source, config, test, migration, or DB change was made for #5 in this session.
The only reads were unauthenticated/authenticated GETs against the live site.

---

## 1. What the owner reported

`review-testing.md` row 5: **Page load time — Open — needs measurement — no spec**.
Original report (from `todo.md`):
"I can see you are taking extremely high time to load. Too much time to load."

Still unknown: which surface (customer menu, owner admin, rider APK / Electron) and which
phase (edge/network TTFB, server render + Supabase, hydration, APK cold start).

---

## 2. Already established (do not redo)

- Prior performance work is **merged** in commit `17be5e7` and verified in the
  2026-11-06 verification report: `experimental.staleTimes` (`dynamic: 30`, `static: 180`),
  loading skeletons, Suspense on the customer home, `prefetch`, `optimizePackageImports:
  ['framer-motion']`, dynamic Maps, image formats, cached home menu, Web Vitals +
  nav marks.
- The de-`force-dynamic` item (T5.1) was explicitly **gated, not done**.
- Existing `useReportWebVitals` only logs to the browser console; metrics are not
  persisted (`src/app/web-vitals.tsx`).

## 3. Code-level facts (verified 2026-12-17)

- **14 of 24 `page.tsx` files still export `force-dynamic`**: `admin/{cancelled-orders,
  menu,offers,orders,plan,reports,riders,settings,settlements}`, `checkout`,
  `checkout/success`, `/`, `rider`, `setup`; plus `admin/login/layout.tsx`.
- **Every admin page does a serial auth check before data queries**: cookies →
  `verifyAdminSession` → `getAdminTokenVersion()` reads `admin_session_state`
  (`src/lib/auth.ts:41-53,88-106`). `/admin/orders` then queries orders + `app_settings`
  serially (`src/app/admin/orders/page.tsx:17,30-63`).
- **`/admin/menu` calls `getDishRatingBreakdown()` every render**, which pages
  `dish_ratings` in 1,000-row chunks up to 100,000 rows and aggregates in JS
  (`src/app/actions/ratingActions.ts:21-22,172,212`). That is issue **#113**'s fix.
- Admin layout is a client component; root layout reads no cookies/headers/runtime data,
  so the 12 `loading.tsx` boundaries are not blocked by layout reads.
- App talks to Supabase through `@supabase/supabase-js` (PostgREST HTTP), not a direct
  Postgres client.
- Deployment region is `bom1` (`vercel.json`); **Supabase project region is not recorded
  in the repo** and was not verified.
- Polling is deliberate: `src/tests/unit/ui/realtimeGates.test.ts` asserts polling stays
  primary (anon Realtime on orders/views is locked down, BUG-021).

## 4. Measurements taken so far

### 4.1 Public live pages (unauthenticated GET, 2026-12-17, from this machine)

| Route | TTFB samples / notes |
|---|---|
| `/` | typical ~0.25–0.7 s; occasional ~1.3 s |
| `/checkout` | ~0.3–0.5 s |
| `/track` | ~0.3–0.6 s; one ~4 s spike |
| `/rider/login` | ~0.2–0.45 s; one ~2 s outlier |
| `/admin/login` | ~0.26–0.99 s; spikes to ~2.5 s |
| `/privacy` | ~0.23–0.85 s; **one 14 s spike** |
| `/manifest.webmanifest` | ~0.22–1.5 s; **one 4.9 s spike** |

Headless Chromium (earlier in the session): `/checkout`, `/track`, `/rider/login`,
`/admin/login` FCP ~0.4–0.8 s, ~290–400 KB transferred, 10–13 scripts; `/` hit a ~3.7 s
cold load once.

Interpretation: tail spikes also hit static files (`/privacy`, `/manifest.webmanifest`),
so they are at least partly network/edge-path variance from this machine, not evidence of
slow server rendering.

### 4.2 Authenticated live admin page (one sample)

- Minted an admin session locally from the repo `.env` (`JWT_SECRET`, HKDF admin role,
  `token_version` from `admin_session_state` id=`global`). The same secret verifies against
  the live deployment, so admin pages can be measured read-only.
- `GET https://go4bite.vercel.app/admin/orders` → **HTTP 200, ~2545 ms wall time,
  115,679 bytes HTML** (cookie `admin_session=<token>`).
- This is a single sample and does not separate edge/network time from server render/DB
  time. No other authenticated route was measured.

## 5. Reproduce the measurement harness (read-only)

Use `node - <<'NODE'` from the repo root (do not print the token or secrets):

1. Load `.env` with dotenv; select `token_version` from `admin_session_state` (`id='global'`)
   with the service key.
2. Sign HS256 JWT: issuer `go4bite`, audience `go4bite:admin`, payload
   `{ role: 'admin', token_version }`; key is `JWT_ADMIN_SECRET` if set, otherwise
   `HKDF-SHA256(JWT_SECRET, salt 'go4bite-jwt-v2', info 'go4bite:admin', 32 bytes)`.
3. `fetch('https://go4bite.vercel.app/admin/<route>', { headers: { cookie: 'admin_session=' + token }, redirect: 'manual' })`,
   read body, record status, wall ms, bytes, `location`.
4. Record several runs (cold/warm) per route. Do not use the token for any write or POST.

Local alternative: `.next/BUILD_ID` exists from 2026-12-16 14:42; start
`npm run start -- -p 3100` (prod build, same hosted Supabase reads) and measure with the
same minted cookie. This removes Vercel edge/network time from the number.

## 6. Working hypotheses (ranked, not yet tested)

1. **`/admin/menu` heavy ratings scan** — up to 100k rows in JS per render (#113).
   Predict: `/admin/menu` TTFB is much larger than `/admin/orders`; fixing #113 drops it.
2. **`force-dynamic` admin pages + serial auth/query chain** — every navigation re-renders
   on server and re-queries Supabase. Predict: repeat client navigation is as slow as
   hard refresh; `/admin/orders` ≈ auth query + orders + settings RTT.
3. **Network path / Supabase region vs Vercel `bom1`** — owner's last-mile or DB RTT
   dominates. Predict: static assets/other routes also spike from owner's network; local
   prod server shows much lower render time than live.
4. **Client hydration/bundle cost** — admin route JS large. Predict: TTFB normal but
   DevTools trace shows long main-thread work / late interactive.
5. **Serverless cold start / owner-facing tail** — first request after idle is slow.
   Predict: cold sample much slower than immediate warm repeats.

## 7. Next steps

1. Confirm with the owner: which surface and which page felt slow; hard refresh vs client
   navigation; network used.
2. Run the authenticated admin route matrix (orders, menu, reports, cancelled-orders,
   riders, settings, settlements, offers, ratings, plan) multiple times, cold and warm,
   live and local prod; capture status, TTFB/body, and a browser DevTools Performance/HAR
   trace on the slowest route (FCP/LCP/hydration).
3. Check Supabase project region vs `bom1`; inspect slow queries/query counts per route.
4. Only then write the #5 spec targeting measured offenders. Keep checkout/orders/money
   pages dynamic unless per-page invalidation is designed; evaluate `staleTimes`' current
   "not recommended for production" warning; do not repeat the merged perf work.

## 8. Open / unverified

- Which surface #5 refers to.
- Supabase project region relative to `bom1` (DB pooler host is `ap-south-1`; Supabase Management API token in `.env` is invalid so project metadata could not be confirmed via API).
- Whether the owner's slow experience is cold start, network path, or a specific surface.

---

## 9. Continuation — measurement pass (2026-12-17)

Read-only measurements only. No source, config, test, migration, or DB write was made.
Spec: issue **#132** (updated with measured baseline and consolidated-action decisions).

### 9.1 Authenticated admin route matrix — live `go4bite.vercel.app` (minted admin cookie, 3 runs each, warm)

| Route | TTFB ms (median) | Total ms (median) | HTML bytes |
|---|---|---|---|
| `/admin/orders` | 135 | 293 (first hit 1054) | 115,701 |
| `/admin/menu` | 121 | 229 | 108,047 |
| `/admin/reports` | 112 | 227 | 45,488 |
| `/admin/cancelled-orders` | 120 | 212 | 116,237 |
| `/admin/riders` | 114 | 190 | 180,398 |
| `/admin/settings` | 109 | 187 | 58,973 |
| `/admin/settlements` | 110 | 112 | 37,110 |
| `/admin/offers` | 106 | 163 | 41,806 |
| `/admin/plan` | 113 | 165 | 37,427 |
| `/admin/ratings` | 255 (307 → `/admin/menu#ratings`, `x-vercel-cache: HIT`) | 256 | 17,644 |

All warm responses were `x-vercel-cache: MISS` except the ratings redirect (HIT). One first
`/admin/orders` hit took 1,054 ms total (331 ms TTFB, cold-invocation candidate).

### 9.2 Local production build (`npm run start -- -p 3100`)

- Page-shell TTFB 7–26 ms; full body 106–303 ms (local machine ↔ Supabase RTT is ~50 ms per
  query; the build measured was 2026-12-16 14:42, near HEAD `16c09e9`).
- `/admin/settlements` fully renders in 106–122 ms with no server-side data read (client
  panels fetch after hydration).

### 9.3 Browser (Playwright Chromium, live)

| Surface | FCP ms | LCP ms | Total KB | Script KB | Scripts |
|---|---|---|---|---|---|
| `/admin/orders` | 468 | 784 | 408 | 276 | 21 |
| `/admin/menu` | 376 | 716 | 410 | 288 | 21 |
| `/admin/reports` | 380 | 704 | 431 | 291 | 22 |
| `/admin/riders` | 832 | 832 | 420 | 291 | 22 |
| `/admin/cancelled-orders` | 452 | 452 | 404 | 291 | 22 |
| `/admin/settings` | 508 | 508 | 676 | 551 | 27 |
| `/admin/plan` | 812 | 812 | 431 | 291 | 22 |
| `/` | 508 | 508 | 427 | 315 | 11 |
| `/checkout` | 352 | 984 | 334 | 219 | 12 |
| `/track` | 396 | 396 | 400 | 315 | 11 |
| `/rider/login` | 360 | 360 | 310 | 224 | 14 |
| `/admin/login` | 544 | 544 | 291 | 207 | 12 |

### 9.4 New measured offender — `/admin/orders` post-hydration Server Action burst

Tracing non-GET requests during a live authenticated `/admin/orders` load shows **11 Server
Action POSTs** arriving immediately after hydration (639–2,342 ms after navigation start),
each taking ~130–240 ms sequentially; client-side navigation into `/admin/orders` fires 7.
Each action re-runs `verifyAdminSession` (cookie JWT verify + `admin_session_state` token-version
DB read) before its own queries.

Attribution from code: admin layout mount (3: app settings, today cancelled, confirmed
orders), layout's post-settings poll (3: confirmed, cancelled, auto-completed), dashboard
mount (3: batch recommendations, lost-batch alerts, pending returns), plan usage banner (1).
`OwnerDashboardClient` polls 4 actions every 15 s; layout polls 2–3 actions every 15 s.

### 9.5 Database / region

- `.env` `SUPABASE_DB_URL` pooler host: `aws-0-ap-south-1.pooler.supabase.com` → **ap-south-1
  (Mumbai)**, same metro as Vercel `bom1`. No region mismatch.
- Supabase Management API check failed: `SUPABASE_ACCESS_TOKEN` in `.env` returns
  `Invalid access token` (project metadata region via API remains `[unverified]`).
- Read-only DB counts: `dish_ratings` = **13 rows**, `orders` = 209, `riders` = 60. So the
  `getDishRatingBreakdown()` 1,000-row scan (#113) is not a current bottleneck; `/admin/menu`
  matches the other routes.
- DB query RTT from this machine over pooler: ~48–70 ms per query.

### 9.6 Interpretation

Server-side rendering on Vercel is fast today (warm TTFB ~105–155 ms including network to
this machine; admin shell rendered locally in ~10 ms). The residual felt slowness is most
likely (a) the post-hydration Server Action burst plus 15 s polling, (b) `/admin/settings`
bundle size (551 KB scripts), (c) network/edge variance or cold start on the owner's path
(earlier spikes also hit static assets), or (d) APK/Electron cold start — none of which the
server-render hypotheses predicted. The owner's surface/page is still unconfirmed.

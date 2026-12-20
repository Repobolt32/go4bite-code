# Current work

Last updated: 2026-12-18 (verified via `git log -1`, `git status`, `gh pr list`, `gh issue list`).
Read this first; update it at the end of each batch instead of re-deriving state from `git log` / `gh issue list`.

## Live state

- Branch `main` (ahead of `origin/main` at `16c09e9` with local agent/CI/docs commits, `#110` rider new-order bell lag fix + device diagnostic, Spec `#154` / Ticket `#155`, Spec `#157` / Tickets `#158`–`#160` + `#150`, Spec `#146` agent slices `#147`/`#149`/`#151`, Spec `#126` / Tickets `#152`–`#153`, `#109` refund fix from PR `#128`, and Spec `#132` / Tickets `#133`–`#138` merged from `feat/132-page-load-latency`).
- Working tree: clean on `main` except untracked root `gsizes.html` / `gtest.html`.
- Stale worktrees: `git worktree prune` still pending; `.worktrees/review-gaps` has uncommitted changes and must not be removed.
- Open PRs:

| PR | Title | Branch | Author |
|---|---|---|---|
| #143 | perf(owner): consolidate orders dashboard snapshot reads (#135) | `feat/135-dashboard-snapshot` | — |
| #142 | perf(admin): parallelize independent admin page queries after auth (#136) | `perf/136-parallelize-admin-page-queries` | — |
| #141 | Page load: lazy-load inactive settings tab forms (#137) | `feat/137-lazy-load-settings-tabs` | — |
| #140 | Page load: add sampled web-vitals diagnostic sink | `feat/138-web-vitals-diagnostic-sink` | app/claude |
| #129 | ci(agent): switch Claude Agent to Muse Ember 1.1 Free | `ci/agent-muse-model` | Repobolt32 |
| #128 | fix(refunds): never mark refunded before provider confirms (#109) | `fix/109-refund-provider-confirm` | Repobolt32 |
| #125 | test(settlement): assert settled balance parity after owner/rider merge | `fix/parity-after-merge` | Repobolt32 |
| #89 | fix(e2e): exact-text locator for delivery-route alert in sweep 1.4 (#82) | `fix/82-failure-path-sweep-14-exact-locator` | app/claude |
| #74 | chore(agents): configure Antigravity Remote Agents setup | `chore/remote-agent-setup` | Repobolt32 |

## Ticket frontier

- **Rider Terminal earnings (spec #154):** `#155` merged to `main` and verified (unit + hosted-DB integration + static/lint/typecheck/build + `rider-return-settlement.spec.ts`); `#156` (`ready-for-human` live deploy & verification) remains.
- **Page load (spec #132):** **#133–#138 merged to `main`** (`feat/132-page-load-latency`): `scripts/measure-page-load.mjs` (`npm run perf:measure`), `getAdminLayoutSnapshot`, `GET /api/admin/dashboard-snapshot` + `getOwnerDashboardSnapshot` + `PlanUsageBanner` snapshot wiring (preserving `#157` abortable GETs), parallelized `/admin/orders` reads after auth, `next/dynamic` lazy settings tab forms (`SettingsTabForms.tsx`), and sampled PII-free `POST /api/metric` sink; verified with `npm run verify:spec` (414 files / 3,848 tests, 0 lint/type errors, 19/19 static gates, `next build`), prod-mode Playwright E2E (4/4), and local prod before/after harness (`docs/plans/2026-12-18-spec-132-page-load-VERIFICATION-REPORT.md`). `#139` live-deploy verification against `go4bite.vercel.app` (and closing PRs #140–#143 / issues #132–#139) remains pending push/deploy.
- **Rider APK nav latency (spec #146):** `#147`, `#149`, `#151` (plus earlier `#150`) merged to `main` (`fix/146-rider-apk-nav-latency`) and closed (`withAbortTimeout`, `GET /api/rider/history`, `GET /api/rider/earnings`, shared `riderGetAuth`, History + Earnings error/Retry UI, TTL fix, and single-flight + exponential backoff for Earnings polling); verified with `lint`, `typecheck`, `verify:static`, unit tests (`403/404` parallel + `orderFriendlyId` `10/10` standalone), `rider-dashboard-stats` integration, `next build`, and prod-build Playwright E2E (`rider-tab-nav-latency`, `rider-pickup-queue-latency`). `#148` device isolation (`ready-for-human` manual) remains.
- **Pickup OTP / manual dispatch action-queue latency (spec #157):** **closed / merged to `main`** (`#157`, `#158`, `#159`, `#160`, plus `#150` overlap): owner order/advisories/pickup-code/rider-info reads + rider dashboard 10 s refresh moved off Server Action queue onto abortable GET routes; verified with `lint`, `typecheck`, `verify:static`, unit tests (`3,681/3,681` + standalone `orderFriendlyId`), `next build`, and prod-build Playwright E2E (`owner-dispatch-queue-latency`, `owner-panels-and-clean-dispatch`, `rider-pickup-queue-latency`).
- **Rider new-order bell lag (#110):** **implemented locally on `main`** (`scheduleRiderOrderPush` with Next.js `after()` + non-request fallback and structured timing logs in `riderPush.ts`; wired into `acceptOrder`, `markFoodReady`, and `updateOrderStatus`; `pushNotificationReceived` foreground offer-refresh signal + listener handle cleanup in `usePushRegistration.ts`; immediate offer refresh on signal in `OrderBroadcast.tsx` keeping eligibility/hidden/dedupe/30s fallback; hosted-build `NEXT_PUBLIC_NATIVE_PUSH_ENABLED` docs in `DEPLOYMENT.md`/`DEPLOY-CHECKLIST.md`/`.env.example`); verified with `lint`, `typecheck`, `verify:static`, unit suite (`414/414` files / `3,860/3,860` tests), and `next build`. Device diagnostic (`docs/plans/2026-12-18-issue-110-rider-bell-device-TEST-PLAN.md`, 2026-12-18) confirmed all 4 live gaps on OnePlus CPH2487: installed APK built without `google-services.json`, `POST_NOTIFICATIONS` not granted (`importance=NONE`), `NEXT_PUBLIC_NATIVE_PUSH_ENABLED` unset in hosted Vercel bundle, and `0` native rows (`5` web) in `push_subscriptions`. Pending deploy + Vercel `NEXT_PUBLIC_NATIVE_PUSH_ENABLED=true` + APK rebuild with `google-services.json`.
- **Other `ready-for-agent` leaves:** #113 owner ratings panel, #82 E2E locator (PR #89 obsolete — target spec removed). (#109 refunds merged to `main` from PR #128 / `a4271c3`.)
- **Owner report date-range selector (spec #126):** **closed / merged to `main`** (`#126`, `#152`, `#153`): `src/lib/reportRange.ts`, paginated range-scoped `getDailyReport`, `ReportRangePicker` (`react-day-picker` v10), URL `searchParams` sync + `<Suspense>`, `GLOSSARY.md` definitions; verified with `lint`, `typecheck`, `verify:static`, unit tests (`403/405` parallel + `orderFriendlyId` `10/10` + `rider/dashboard/page.test` `56/56` standalone), `next build`, and prod-build Playwright E2E (`owner-reports-date-range.spec.ts`). Pending push to `origin/main`.
- **`ready-for-agent` specs:** #5 rider speed & customer-tracker reliability (S1–S5; child tickets #6–#11 closed). (`#146` agent slices `#147`/`#149`/`#150`/`#151` merged; only `#148` manual device isolation remains.)
- **`ready-for-human`:** #131 unit-test audit, #4 and #3 E2E residuals, #83–#87 E2E residuals.
- **Factory-retro leftovers (open):** #94, #130.

## Next step

1. Preflight (2026-12-18) done locally for VM/persistent-machine run:
   - Tree committed (agent config, CI env fix, docs); push of 3 commits still fails with connection reset.
   - Local baseline green: `verify:static`, `lint`, `typecheck`, unit 397 files / 3622 tests, integration 11 files / 51 tests, Playwright smoke 16/16 (4.1m).
   - GitHub Actions blocked by account billing ("recent account payments have failed or your spending limit needs to be increased") — 2s job failures on PR #142/#143 are from this, not the repo. Main integration job was also fixed by adding `SUPABASE_DB_URL` to its env (`a1a29f9`).
2. Then choose VM/persistent run scope and merge policy; Spec `#132` (`#133`–`#138`) is merged locally to `main` (PRs `#140`–`#143` superseded once pushed, `#139` live-deploy check pending push/deploy). Sources:
   - `docs/handoffs/2026-12-17-issue-5-page-load-handoff.md`
   - `docs/research/2026-12-17-issues-5-6-page-load-bell-latency.md`
   - `docs/plans/2026-12-16-integration-regression-ports-TEST-PLAN.md` (pending integration/regression ports)

## Notes

- **Review item 8 reproduced (2026-12-17, pickup OTP ~20 s / owner dispatch 35+ s):** reproduced on phone + desktop live app. Evidence: `docs/plans/2026-12-17-pickup-otp-dispatch-latency-TEST-PLAN.md`. Spec `#157` (`#158`, `#159`, `#160`) merged to `main` and issues closed (`GET /api/admin/orders`, `batch-recommendations`, `lost-batch-alerts`, `pending-returns`, `orders/[orderId]/pickup-code`, `riders/[riderId]`, and `GET /api/rider/dashboard`; `PickupCodePanel` load-once + visibility/status recovery; single-flight + `AbortController` timeout + exponential backoff; stale-poll mutation-epoch guard; prod-build E2E held-refresh regressions). Pending push/deploy to remote.
- **Rider APK nav-latency diagnosis (2026-12-17, issue #5 follow-up):** reproduced in-app on the OnePlus CPH2487. Requests intermittently queue in WebView's network stack for 8–75 s *before being sent* (`sendStart` 14–18 s late in CDP timing); once sent, server answers in ~100–200 ms. PC replay of the same server-action POST: 12/12 in 136–548 ms. Phone ping to router and 8.8.8.8 during a stall: 0% loss, 3–78 ms. Evidence and measurements: `docs/plans/2026-12-17-rider-apk-nav-latency-TEST-PLAN.md` (Results); continuation handoff: `docs/handoffs/2026-12-17-rider-apk-nav-latency-handoff.md`. Spec `#146` app-side slices (`#147`, `#149`, `#150`, `#151`) are now implemented and merged to `main` (`withAbortTimeout`, `GET /api/rider/history`, `GET /api/rider/earnings`, `GET /api/rider/dashboard`, shared `riderGetAuth`, honest error + Retry states, and single-flight + backoff polling); only `#148` (`ready-for-human` manual device isolation) remains open pending push/deploy and on-device re-test.
- CI only in `.github/workflows/`: `ci.yml`, `security.yml`, `build-apk.yml`. No autonomous agent workflows run on issues or PRs.
- Agent-config pass: `docs/plans/2026-12-17-agent-config-discipline-PLAN.md`.
- **GST invoice serial & Petpooja POS quick wins (2026-12-20, committed locally on `main`):** Added `20261220000000_gst_invoice_serial.sql` (`orders.invoice_number`/`invoice_fy`/`invoice_issued_at`, `invoice_fy_counters`, `allocate_order_invoice_number`), wired first-`TAX INVOICE`-print allocation in `printActions.ts`/`printing/client.ts`, updated `kot.js` & `bill.js` (top `PAID`/`COD - COLLECT CASH` banner, top `PICKUP CODE`, bold `#ORD-XXXX`, `Invoice No:` vs `Bill No:`, `Total Qty`), updated `OrderCard.tsx` header (`#ORD-XXXX`, `COD`/`PAID`/`UNPAID` badge, clickable phone, `₹` total), and documented the full card audit in `docs/research/2026-12-20-admin-owner-order-card-audit.md`. Verified: `lint`, `typecheck`, `verify:static` (19/19), `next build`, affected unit suites (`12/12` files / `122/122` tests), `gstInvoiceSerial.test.ts` (`4/4` EmbeddedPostgres), and `orderFriendlyId.test.ts` (`10/10` standalone). Hosted DB migration not yet applied; local `main` not pushed.

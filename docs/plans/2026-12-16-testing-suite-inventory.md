# Testing suite inventory — pre-rebuild archive

Date: 2026-12-16
Branch: `fix/e2e-determinism-migration-ledger`
Archive commit: `0f9e361` (working tree snapshot before removal)
Plan of record: `review-e2e-tests.md`

This file records what the old suite covered **before** the E2E + integration
layers are removed for the rebuild, so no invariant is lost when the files are
deleted. The full files remain recoverable from commit `0f9e361`.

## Summary

| Layer | Files | Action | Notes |
|---|---:|---|---|
| Unit (Vitest) | 393 test files (~2,650 tests; 12 test dirs + co-located) | **Keep** | Audit anti-patterns in issue #131 |
| Integration (Vitest) | 43 test files + 1 helper | **Remove** | Rebuild against a dedicated hosted test Supabase project (step 5, not started) |
| E2E (Playwright) | 47 specs in `src/tests/e2e/` + 9 specs in `tests/` + 8 helpers/setup files + 2 PNG artifacts | **Remove** | Rebuild only critical journeys (step 5, not started) |
| Playwright configs | 4 (`playwright.config.ts`, `.smoke`, `.prod`, `.14`) | **Remove** | Replace with one prod-build config in step 5 |
| Vitest configs/setup | `vitest.config.ts`, `vitest.integration.config.ts`, `src/tests/setup*.ts`, `envBootstrap.ts` | **Keep** | Integration config now fails fast on missing/placeholder DB env |

Out of scope/retained for now: unit tests, `scripts/check-static-gates.mjs`,
`scripts/link-agent-skills.mjs`, CI workflow cutover (step 6, skipped), product
test seams under `src/app/api/e2e/` and `src/proxy.ts` (step 6/7, skipped).

## Layer 1 — Unit (kept)

393 test files total: 366 under `src/tests/unit/` + 27 co-located in `src/`.

| Area | Files | Invariants covered |
|---|---:|---|
| `src/tests/unit/actions` | 86 | Server Actions: order create/accept/cancel/return lifecycle, owner dispatch, rider accept/deliver/settlement/history, refunds/amounts, payment coupling/settings, auth + rider login, batch held-pair, menu/offer/settings/license actions, tracking tokens, TOTP, error/failure paths |
| `src/tests/unit/lib` | 69 | Pure rules: pricing, delivery fee, bill math, refund amount, cancellation preview, settlement/payout, batch dissolution/matrix, distance/routing, validation, rate limits, auth/role/tokens, delivery/pickup codes, webhook replay, Razorpay/payment verification, license, WhatsApp outbox, perf/electron helpers |
| `src/tests/unit/migrations` | 34 | Migration/schema contract checks (audit candidates for source-text style) |
| `src/tests/unit/security` | 30 | VC security gates: JWT scoping, role confusion, cookie hardening, webhook replay, refund race/integrity, COD gate, delivery proof/fee evasion, GPS velocity, license fail-open, cron fail-closed, upload magic bytes, PII leaks, env audit |
| `src/tests/unit/components` | 82 | Component rendering/interaction: history, earnings, terminal, pickup code, broadcast, menus, checkout tracker, live banner, admin/owner/rider panels |
| `src/tests/unit/app` | 12 | App Router page behaviour (login, rider dashboard, etc.) |
| `src/tests/unit/api` | 9 | API route handlers, webhook routes, cron, rate-limit reset seam |
| `src/tests/unit/config` | 4 | Next/Capacitor/perf configuration contracts |
| Remaining `src/tests/unit` (18 root-level + 22 in checkout/design/electron/hooks/printer/printing/redirect/rider/scripts/track/types/ui) | 40 | Regression files for bugs 049–065, HUNT issues, template drift, settlement cancelled, payout config, cart isolation, tracker/riders, printing, hooks, types, design, scripts, redirect |
| Co-located `src/**/*.test.*` | 27 | Component/lib/hook/app tests next to their source (not under `src/tests/`; not included in the 366 above) |

Full file list: `git ls-tree -r --name-only 0f9e361 src/tests/unit src | grep '\.test\.'`

## Layer 2 — Integration (removed)

43 test files + `src/tests/integration/license/license-helpers.ts`.

| Area | Files | Invariants covered |
|---|---|---|
| `auth` | `auth-hardening.test.ts` | Auth hardening migration proof against DB |
| COD | `cod/create-order.test.ts`, `cod/offline-restaurant.test.ts`, `cod/owner-lifecycle.test.ts` | Order creation, offline restaurant guard, owner lifecycle persisted state |
| Delivery | `delivery/delivery-handover.test.ts`, `delivery-proof-invariant.test.ts` | Handover proof, delivery proof invariant |
| Batch | `batch_held_pair_rpc.test.ts`, `batch-cancel-dissolution.test.ts`, `join_batch_rpc.test.ts`, `join-offline-guard.test.ts` | RPC guards, batch dissolution/cancel, offline batch backstop |
| Lifecycle | `lifecycle/full-lifecycle.test.ts`, `lifecycle/order-status-check.live.test.ts`, `lifecycle/rapido-cod-settlement.live.test.ts`, `lifecycle/return-handback-otp.live.test.ts`, `lifecycle-business-rules.test.ts` | End-to-end ordering lifecycle, status constraints, COD settlement on auto-complete, return handback OTP, business rules |
| Money / refunds / settlement | `billing_integration.test.ts`, `order-total-guard.test.ts`, `penalty-carry-forward.test.ts`, `settlement-atomic.test.ts`, `webhook-ledger.test.ts`, `vc1-reader-atomic.test.ts`, `settings/auto-cancel-refund.live.test.ts`, `settings/auto-reject-window.live.test.ts`, `settings/usage-billable.live.test.ts` | Totals, penalties, atomic settlement, refund auto-cancel/stage/amount, auto-reject window, billable usage, webhook ledger, atomic reader |
| Payments | `payments/payment-settings-live.test.ts` | Payment settings persistence, test-mode Razorpay API |
| RLS / security | `rls/anon.test.ts`, `rls/rpc-lockdown.test.ts` | Anon read/write lockdown, RPC anon lockdown |
| License | `license/license.happy-path.test.ts`, `license/license.sad-path.test.ts`, `license/locked-createorder.drill.test.ts`, `license/trial-lifecycle.drill.test.ts`, `license/usage-credit.live.test.ts` | License happy/sad paths, locked create-order drill, trial lifecycle, usage credit |
| Pickup / recovery / tracking | `pickup-otp/rider-entered-pickup.live.test.ts`, `recovery-otp.test.ts`, `tracking-pipeline-rpc.test.ts`, `rider-entry-redirect.test.ts`, `rider-profile-lock.live.test.ts` | Pickup OTP, recovery OTP, tracking RPC pipeline, rider entry redirect, profile lock |
| Misc | `bug064-dbclock.test.ts`, `db_integration.test.ts`, `menuAi-live.test.ts`, `perf-query-clamping.test.ts`, `trial-polish-behavior.test.ts`, `whatsapp/outbox.test.ts` | Clock skew guard, DB integration, Menu AI live, query clamping, trial polish, WhatsApp outbox |

Known issues with the old integration suite (why it is rebuilt): it ran against
the same configured DB as E2E rather than a dedicated hosted test project, many
suites were `describe.skipIf(!isDBConfigured)`, and some were `.live` against
shared data.

## Layer 3 — E2E (removed)

47 specs under `src/tests/e2e/`:

- **Checkout / customer:** `cart-persistence` (root `tests/`), `checkout-address-book` (root), `checkout-blocked-order`, `checkout-fee-display`, `cod-cancel-window`, `cod-happy-path`, `discount-offer`, `offer-scenarios`, `online-money-path`, `double-click-repro`, `e2e-payment-edge`, `razorpay-upi-payment`, `razorpay-csp`, `login-during-grace`
- **Order lifecycle / owner:** `cancel-refund`, `e2e-refund-paths`, `e2e-order-integrity`, `order-lifecycle-hardening`, `owner-delivery-override`, `owner-rider-smoke`, `release-window`, `settlement-flow`, `delivery-code`, `e2e-webhook-integrity`, `e2e-security-anon`
- **Batch / dispatch / tracking:** `batch-cancel-dissolution`, `batch-combine-dispatch`, `batch-eligibility-regressions`, `batch-failure-paths`, `batch-failure-paths-keyless`, `batch-posthoc-merge`, `admin-manual-dispatch-delivery`, `tracking-link`, `tracker-map-gate`, `p2-tracker-session`
- **Rider:** `e2e-rider-money`, `rider-gps-refresh`, `acceptance-payout`, `w2-w5-manual-verification` (root `rider-trip-sim`, `live-rider-movement`, `tracker-staleness-vc` too)
- **Other/UX/perf:** `acceptance-settings-delivery`, `admin-plan-page`, `admin-totp`, `failure-path-sweep`, `failure-path-sweep-14`, `perf-navigation-prod`, `push-assets`, `route-audit`, `search-offline-fixes`, `state-ux-repros`, `capacitor-cart` (root), `clone-identity` (root), `three-tab-shell` (root), `cod-revenue-cost-vc` (root)

9 specs under root `tests/`: `capacitor-cart`, `cart-persistence`,
`checkout-address-book`, `clone-identity`, `cod-revenue-cost-vc`,
`live-rider-movement`, `rider-trip-sim`, `three-tab-shell`,
`tracker-staleness-vc` (plus `checkoutHelpers` etc. live under
`src/tests/e2e/`).

Helpers/setup removed with `src/tests/e2e/`: `authTokens.ts`,
`checkoutHelpers.ts`, `e2eMenuSeed.ts`, `e2eRateLimit.ts`, `e2eSession.ts`,
`global-setup.ts`, `licenseE2E.ts`, `rate-limit-reset.setup.ts`.

Known issues with the old E2E suite (why it is rebuilt): business rules tested
in the browser, shared live DB with serialization projects
(`e2e-serial-global`), three dev servers (`:3000`, `:3001`, `:3002`), dev
server instead of production build in CI, and a smoke list drifted from the
documented 6-spec/15-test gate.

## Step-2 status and follow-ups

- **Dedicated test Supabase project — BLOCKED:** `supabase projects create
  go4bite-test --org-id igmmbqgyjfdnggaeikmh --region ap-south-1` returned
  `entitlement_required` (free-plan limit: 2 active free projects per admin).
  Owner must upgrade the org plan, pause/delete an existing free project, or
  provide a test project. No project or secret was created/modified.
- **Integration config fail-fast — DONE:** `vitest.integration.config.ts` now
  requires `NEXT_PUBLIC_SUPABASE_URL`, an anon/publishable key, a
  secret/service-role key, and `SUPABASE_DB_URL`, and rejects placeholder
  values instead of letting suites silently skip.
- **Unit audit — TICKET:** #131 (open, `ready-for-human`).
- **E2E rebuild — DONE (2026-12-16):** new `playwright.config.ts` and 8 specs /
  16 `@smoke` tests under `src/tests/e2e/` (`owner-rider-smoke.spec.ts`,
  `cancel-refund.spec.ts`, `cod-delivery-journey.spec.ts`,
  `owner-release-dispatch.spec.ts`, `online-payment.spec.ts`,
  `rider-return-settlement.spec.ts`, `batch-dispatch.spec.ts`,
  `checkout-idempotency.spec.ts`) plus helpers in `src/tests/e2e/support/`.
  The 5 added tests import only the missing critical journeys from the old
  suite (batch combine/delivery + cancel dissolution, owner override, late COD
  cancellation, checkout retry/idempotency); webhook/RLS/refund/concurrency
  depth stays in integration. Local runs use `next dev`; CI (and
  `E2E_WEB_SERVER=prod`) runs `npm run build && npm run start` with
  `E2E_MODE=false`, `E2E_ALLOWED=false`, `NEXT_PUBLIC_ENABLE_COD=true`, and
  `LICENSE_ALLOW_UNCONFIGURED=true` for the license-less CI env. Verified
  locally against both dev and prod builds (16/16 pass each); GitHub Actions
  not yet re-run.
- **CI cutover — PARTIAL:** `smoke` and `full-e2e` now resolve through
  `npm run test:e2e:smoke` / `test:e2e:full` to the new E2E suite.
  `integration` still points at the removed `src/tests/integration` suite —
  disable that job or rebuild integration before relying on it.

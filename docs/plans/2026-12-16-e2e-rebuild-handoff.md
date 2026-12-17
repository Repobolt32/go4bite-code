# E2E Rebuild — Handoff for Next Session

Date: 2026-12-16
Branch: `fix/e2e-determinism-migration-ledger`
Status: 8 specs / 16 tests built and verified (dev + prod); **nothing committed**.
Reference docs: `review-e2e-tests.md`, `docs/plans/2026-12-16-testing-suite-inventory.md`, `docs/plans/2026-12-16-e2e-remaining-journeys.md`, `docs/plans/2026-12-16-e2e-import-critical-journeys.md`.

## What exists now

### Config
- `playwright.config.ts`
  - Loads `.env` then `.env.e2e` (process env wins).
  - `testDir: ./src/tests/e2e`, serial, 1 worker, `@smoke`/full both available.
  - Local: `npm run dev`. CI or `E2E_WEB_SERVER=prod`: `npm run build && npm run start`.
  - Web-server env forces `E2E_MODE=false`, `E2E_ALLOWED=false`,
    `NEXT_PUBLIC_ENABLE_COD=true`, `NEXT_PUBLIC_RESTO_APP_URL=baseURL`,
    `LICENSE_ALLOW_UNCONFIGURED=true` (CI has no central-license secret).
  - Failure artifacts: screenshot, trace on first retry, video in CI, HTML report.

### Helpers (`src/tests/e2e/support/`)
- `env.ts` — loads env files, validates required vars lazily, fails fast.
- `db.ts` — service-role Supabase client, `resolveRestaurantId()` by
  `NEXT_PUBLIC_RESTO_ID`, `createRider()` (bcrypt password, offline unless
  `isOnline: true`), `getOrder()` (asserted columns incl. batch, override,
  idempotency, cancel reason), `seedOrder()` (explicit state incl.
  `durationSeconds`), `deleteOrder` / `deleteCustomerByPhones` /
  `deleteRider` / `deleteRiderBatches` / `deleteRiderSettlements`,
  `uniqueSuffix()`, `uniquePhone()`.
- `auth.ts` — mints role-scoped JWTs matching `src/lib/jwtSecrets.ts` +
  `src/lib/auth.ts` (issuer `go4bite`, audience `go4bite:<role>`, HS256,
  HKDF-SHA256 from `JWT_SECRET`): `mintAdminToken()` reads
  `admin_session_state.token_version`; `mintRiderToken(rider)` reads
  `riders.token_version`; `signCustomerSession(phone, orderIds)`.
- `fixtures.ts` — `test.extend` `resources` fixture; teardown deletes orders
  (cascade), customers by phone, then per unreferenced rider: batches,
  settlements, rider. `newRoleContext(browser, { baseURL, geolocation? })` for
  extra users; `newAdminContext` / `newRiderContext` add role cookies.

### Specs (`src/tests/e2e/`)
| Spec | Tests | What it proves |
|---|---|---|
| `owner-rider-smoke.spec.ts` | 2 | Anonymous `/admin/orders` redirects to login; real admin login opens Owner Dashboard; real rider login (throwaway rider) opens Terminal. |
| `cancel-refund.spec.ts` | 3 | Seeded online orders cancelled via tracker UI: stage 0 refunds full total; stage 2 refunds total − delivery fee − `restaurant_settings.cancellation_fee`; both set `payment_status = requires_refund`. Late COD stage 1 shows partial-refund copy, stores total − fee, stays `payment_status = pending`, and shows no online refund copy. |
| `cod-delivery-journey.spec.ts` | 1 | Full COD: menu → checkout + Playwright geolocation → COD → owner bell accept after release window → Food Ready → pickup code → rider Confirm pickup → customer tracker handover code → rider delivers with code → `delivered`, COD `paid`, proof timestamps, rider totals credited once, tracker delivered step current. Rider is assigned via DB fixture (not broadcast queue). |
| `owner-release-dispatch.spec.ts` | 3 | Confirmed COD order hidden from owner card + bell popup until `created_at` passes 30 s release window, then accepts; unassigned ready order manual-dispatched (`out_for_delivery`, manual fields, pickup code closed) and owner-marked `delivered` + COD `paid`; rider-held override refuses a <3-char reason, then settles delivered with audit fields, COD paid, expected rider payout credited once. |
| `online-payment.spec.ts` | 2 | Online checkout creates pending order + test-mode provider order (widget script stubbed); forged callback rejected with `Signature verification failed.` and DB untouched; seeded captured online order flows accept → Food Ready → manual dispatch → customer handover code → rider delivery, credited once with expected payout. |
| `rider-return-settlement.spec.ts` | 2 | Stage-3 cancel creates pending return + return-leg payout + owner handback code; wrong rider OTP counts attempt, owner code marks returned; weekly settlement pays returned leg ₹40 once, credits rider, UI shows Settled. |
| `batch-dispatch.spec.ts` | 2 | Owner combines rider-held A + unassigned B via recommendation (real route), verifies shared batch/stop order, manual dispatch moves both stops, rider sees one grouped trip and delivers stop 1 then stop 2 (stop 2 disabled first), each credited once. Customer cancel of stop 2 dissolves batch/row, survivor stays ready, dispatches solo and rider sees no batch trip. |
| `checkout-idempotency.spec.ts` | 1 | Real COD checkout: first createOrder response is fetched server-side then aborted; retry via rapid double-click reuses the persisted idempotency key, lands on success with one DB row for the phone and non-null key. |

### Scripts
`package.json`:
- `test:cod:e2e` → `cod-delivery-journey.spec.ts`
- `test:e2e` → `playwright test`
- `test:e2e:smoke` → `playwright test --grep @smoke`
- `test:e2e:full` → `playwright test`

### Verified locally (2026-12-16)
- First 3 specs: `npm run test:e2e:smoke` (dev) 5/5 passed; prod build 5/5 passed.
- Remaining 3 specs added: 6/6 passed on dev (`owner-release-dispatch`,
  `online-payment`, `rider-return-settlement`).
- Imported 5 tests (batch ×2, override, late COD cancel, checkout
  idempotency) on 2026-12-16: targeted 9/9 (batch 2 + others 7) passed.
- Full suite dev: 16/16 passed (3.2m). Prod-build smoke:
  `E2E_WEB_SERVER=prod E2E_REUSE_SERVER=false npx playwright test --grep @smoke`
  16/16 passed (2.3m including build + start).
- Targeted component units: `PendingReturns.test.tsx` +
  `ReturnToRestaurantCard.test.tsx` 7/7 passed.
- `npm run lint`, `npm run typecheck`, `npm run verify:static`: clean.
- Docs updated: `review-e2e-tests.md`, inventory plan, `CLAUDE.md`,
  remaining-journeys plan.

### Workspace notes
- Uncommitted edits: `CLAUDE.md`, `package.json`, `review-e2e-tests.md`,
  `docs/plans/2026-12-16-testing-suite-inventory.md`.
- Untracked: `.agents/skills/playwright-best-practices/` (installed skill),
  `playwright.config.ts`, `src/tests/e2e/`. Leave `gsizes.html`,
  `gtest.html` alone (pre-existing, unrelated).
- `.claude/skills/...` is gitignored; `npm run skills:link` junctions skills for
  local agents.
- Server logs print action arguments including session tokens (pre-existing);
  don't paste raw logs into tickets/PRs.

## Remaining E2E coverage (from `review-e2e-tests.md`) — DONE 2026-12-16

All three remaining critical journeys are now covered by `@smoke` specs
(plan: `docs/plans/2026-12-16-e2e-remaining-journeys.md`):

| Journey | Covered now | Notes |
|---|---|---|
| Customer online (Razorpay) order | `online-payment.spec.ts` | Only external widget script stubbed; one real test-mode provider order; forged client callback rejected. Webhook HMAC/replay/forged capture stays in integration. |
| Cancel / refund | `cancel-refund.spec.ts` (stages 0, 2) + `rider-return-settlement.spec.ts` (stage 3) | Stage 3 asserts refund entitlement, `requires_refund`, return row + OTP. |
| Owner accept / dispatch | `owner-rider-smoke` / `cod-delivery-journey` + `owner-release-dispatch.spec.ts` | Release window gate, manual dispatch for unassigned order, owner delivery closure COD paid. |
| Rider deliver / settlement / return | `cod-delivery-journey` + `online-payment` (delivery payout) + `rider-return-settlement.spec.ts` | Return handback OTP + weekly settlement row, rider totals, settled UI. |

Imported follow-up critical journeys (2026-12-16, plan:
`docs/plans/2026-12-16-e2e-import-critical-journeys.md`): batch combine
dispatch + cancel dissolution (`batch-dispatch.spec.ts`), owner delivery
override (`owner-release-dispatch.spec.ts`), late COD cancellation
(`cancel-refund.spec.ts`), checkout lost-response retry/idempotency
(`checkout-idempotency.spec.ts`). Webhook/capture/provider/RLS/concurrency
depth is intentionally left to the future integration suite, not duplicated in
E2E. Optional follow-ups (not blocking): force-close return variant,
webhook/capture integration fixtures. Integration suite rebuilt against the
hosted Supabase project configured in `.env`.

## Gotchas learned this session
- **Orphaned dev server on Windows:** Playwright can leave `next dev` holding
  `:3000` after a run; the next webServer start then times out at 300000ms.
  Find the listener PID and stop only that process (verify command line points
  to this repo's `next start-server.js`) before rerunning.
- **Prod run:** first prod attempt timed out waiting on webServer while a plain
  `npm run build` took 16.6s; rerun with a free port was clean. If CI prod
  webServer times out, inspect job logs.
- **Admin popup timing:** confirmed orders are hidden until the shared 30s
  free-cancel window (anchored on `paid_at` online / `created_at` COD). Admin
  layout polls `getConfirmedOrders` every 15s and `OwnerDashboardClient` every
  15s; popup wait is 75s. The bell accept path does not refresh the dashboard
  list, so reload `/admin/orders` after accept to find the card.
- **Pickup/delivery codes:** owner `PickupCodePanel` polls every 5s; rider
  `Confirm pickup` calls `verify_pickup_code` and moves `ready` →
  `out_for_delivery`; rider delivery requires fresh GPS (<60s) within 0.2 km of
  the order's lat/lng and the 4-digit customer code from the tracker. Both
  customer checkout and rider context use the same Playwright geolocation.
- **Admin auth:** proxy redirects unauthenticated `/admin/*` to `/admin/login`;
  minted `admin_session` cookie must include the current DB `token_version`.
  Never re-enable `E2E_MODE` for tests.
- **Live DB:** tests hit the real hosted Supabase project (shared with dev data).
  Only delete rows your test created via the fixture; use unique prefixes.
- **Archive reference:** removed old suites are readable with `git show 0f9e361:<path>`.

## Open items / decisions
- **CI cutover:** `smoke` and `full-e2e` jobs now invoke the new scripts/config,
  but GitHub Actions hasn't been run yet. The `integration` job still targets
  removed `src/tests/integration` — rebuild integration or disable that job.
- **License in CI:** chose `LICENSE_ALLOW_UNCONFIGURED=true` in webServer env;
  alternative is wiring `NEXT_PUBLIC_LICENSE_ANON_KEY` into the E2E jobs.
- **Skill tracking:** decide whether to commit
  `.agents/skills/playwright-best-practices/` (`.claude` copy is ignored).
- **Commit:** none yet; commit only on owner's instruction.
- **Remaining helpers:** webhook signer fixture and fake clock still to add
  when integration/webhook tests are rebuilt.

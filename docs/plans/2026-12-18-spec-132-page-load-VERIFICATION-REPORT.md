# Spec #132 — Page Load Latency Verification Report (Local Production Build)

Date: 2026-12-18
Branch: `feat/132-page-load-latency` (merged to `main`)
Tickets covered: `#133`, `#134`, `#135`, `#136`, `#137`, `#138` (`#139` live-deploy check against `go4bite.vercel.app` remains pending push/deploy).

## 1. Local Production-Build Harness Comparison (`scripts/measure-page-load.mjs`)

Measured read-only with a minted admin session against `npx next start -p 3100` (3 HTTP runs/route median + Playwright Chromium):

| Route | Group | Before Total ms | After Total ms | Before Actions | After Actions | Before Admin GETs | After Admin GETs | Before Script KB | After Script KB |
|---|---|---:|---:|---:|---:|---:|---:|---:|---:|
| `/admin/orders` | admin | 611.0 | 277.0 | 4 | 1 | 7 | 5 | 297.3 | 269.6 |
| `/admin/menu` | admin | 550.2 | 335.8 | 4 | 2 | 0 | 0 | 297.3 | 270.2 |
| `/admin/reports` | admin | 473.7 | 196.9 | 3 | 1 | 0 | 0 | 297.3 | 269.6 |
| `/admin/cancelled-orders` | admin | 394.7 | 199.8 | 3 | 1 | 0 | 0 | 297.3 | 269.6 |
| `/admin/riders` | admin | 381.9 | 203.0 | 3 | 1 | 0 | 0 | 297.3 | 269.6 |
| `/admin/settings` | admin | 353.2 | 260.1 | 4 | 2 | 0 | 0 | 575.3 | 568.6 |
| `/admin/settlements` | admin | 17.2 | 32.2 | 5 | 3 | 0 | 0 | 297.3 | 269.6 |
| `/admin/offers` | admin | 348.6 | 190.0 | 3 | 1 | 0 | 0 | 297.3 | 269.6 |
| `/admin/plan` | admin | 380.0 | 296.2 | 3 | 1 | 0 | 0 | 297.3 | 269.6 |
| `/` | public | 11.5 | 44.5 | 2 | 2 | 0 | 0 | 302.6 | 304.8 |
| `/checkout` | public | 13.3 | 64.1 | 2 | 2 | 0 | 0 | 208.9 | 210.2 |
| `/track` | public | 9.0 | 59.7 | 0 | 0 | 0 | 0 | 302.6 | 304.8 |
| `/rider/login` | public | 6.6 | 9.1 | 1 | 1 | 0 | 0 | 215.2 | 216.6 |
| `/admin/login` | public | 8.2 | 24.4 | 4 | 2 | 0 | 0 | 197.1 | 197.8 |

Client navigation (`/admin/menu -> /admin/orders`):
- Before: 1 Server Action, 7 `/api/admin` GETs (`528.5 ms`)
- After: 0 Server Actions, 5 `/api/admin` GETs (`642.9 ms`; 1 `/api/admin/dashboard-snapshot` + per-card `pickup-code`/`riders` fetches on active orders)

Notes:
- `/admin/settings` default `?tab=info` still loads `RestaurantInfoForm` + `LocationSettingsForm` (which includes Google Maps JS SDK and QR/image libs on the active `info` tab), while the other 6 tabs are code-split into separate async chunks via `next/dynamic` (`SettingsTabForms.tsx`).
- Post-hydration Server Actions on `/admin/orders` dropped from 4 (and 10–11 pre-`#157`) to 1 (`getAdminLayoutSnapshot`). `OwnerDashboardClient` preserves `#157`'s abortable `GET` architecture via `GET /api/admin/dashboard-snapshot` so background refreshes never contend on the Server Action queue.

## 2. Verification Gates Run (2026-12-18)

- `npm run verify:spec` (after final edits, `17371eb`):
  - `npm run lint`: PASS (0 errors, 0 warnings)
  - `npm run typecheck`: PASS
  - `npm run verify:static`: PASS (all 19 gates)
  - `npm run test`: PASS (414 files, 3,848 tests)
  - `npm run build`: PASS
- Prod-mode Playwright E2E (`npx next start -p 3100`, `4/4` passed):
  - `src/tests/e2e/orders-dashboard-budget.spec.ts` (2 tests)
  - `src/tests/e2e/owner-dispatch-queue-latency.spec.ts` (1 test)
  - `src/tests/e2e/owner-panels-and-clean-dispatch.spec.ts` (1 test)

## 3. Open Follow-up (`#139`)

- Push `main` and deploy to Vercel, then run `npm run perf:measure -- --base-url https://<live-app>` and record the live before/after numbers on GitHub issue `#132`.

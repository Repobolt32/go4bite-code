# E2E import — remaining critical journeys

Date: 2026-12-16
Branch: `fix/e2e-determinism-migration-ledger`
Status: DONE — 5 tests added; E2E 8 specs / 16 `@smoke` tests.
Sources: `review-e2e-tests.md`, archived suite at `0f9e361`,
`docs/plans/2026-12-16-e2e-rebuild-handoff.md`.

## Scope

Import only the missing critical browser journeys; do not duplicate integration
coverage (webhook HMAC/replay, RLS, refund execution, concurrency, security
depth, provider capture) in E2E.

| Spec | Test | Invariant |
|---|---|---|
| `batch-dispatch.spec.ts` | combine + dispatch + delivery | Rider-held A + unassigned B combine via owner recommendation; one batch row; both stops move `out_for_delivery`; rider sees one grouped trip; stop 2 gated until stop 1 delivered; each delivery credits stored earnings once (sum = rider `total_earnings`, `total_deliveries = 2`). |
| `batch-dispatch.spec.ts` | cancel stop 2 dissolves | Customer cancel of stop 2 clears both `batch_id`/`batch_index`, deletes batch row, survivor stays `ready`/rider-held and dispatches solo; rider sees no batch trip. |
| `owner-release-dispatch.spec.ts` | owner override | Short reason (<3 chars) refused client-side with toast and no DB change; valid reason settles `delivered` + COD `paid`, stamps `delivery_override_at/reason/by = owner`, credits expected rider payout once. |
| `cancel-refund.spec.ts` | late COD cancel | After 30 s window, COD cancel sheet shows partial-refund copy, no online refund preview; DB stage 1, `cancellation_refund_amount = total - fee`, `payment_status` stays `pending`, reason stored, no online refund copy. |
| `checkout-idempotency.spec.ts` | retry + double-click | Server commits COD order then response aborts; retry via rapid `dblclick` reuses persisted idempotency key and lands on success with exactly one DB row for the phone. |

## Fixtures / writes

- Unique per-test customer names/phones, throwaway riders (`createRider`, online
  for batch), orders seeded via `seedOrder` (explicit `durationSeconds`), or
  placed through real checkout UI for the idempotency test.
- Batch stops are ~44 m apart (`restoLat + 0.01` / `+ 0.0104`) and rider
  context geolocation is at stop 1, keeping both deliveries within the 0.2 km
  proof tolerance without a GPS velocity hop.
- Live DB writes: test-owned orders, order items/pickup codes, batch rows,
  rider rows. Cleanup in `resources` fixture: orders first, customers by phone,
  then per rider batches + settlements + rider. No global settings mutated.
- External calls: one real Google route/matrix path for owner recommendation
  and batch combine; one test-mode Razorpay call in the existing online spec
  (not touched here).

## Verification (2026-12-16)

- `npm run lint && npm run typecheck`: pass.
- Targeted new/affected specs on dev (`--workers=1`): batch 2/2; owner 3/3,
  cancel 3/3, checkout 1/1.
- Full dev suite: 16/16 passed (3.2m).
- Prod-build smoke (`E2E_WEB_SERVER=prod E2E_REUSE_SERVER=false npx playwright
  test --grep @smoke --workers=1`): 16/16 passed (2.3m incl. build/start).
- `npm run verify:static`: all gates pass.

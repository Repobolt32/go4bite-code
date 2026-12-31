# Spec #225B — Customer Unavailable: Test Plan

Date: 2026-12-31
Branch: `feat/225b-customer-unavailable` (worktree `.claude/worktrees/spec-225b`)

## Canonical source

- Spec #225 section B "Customer unavailable after arrival"
- Tickets #237 (arrival/call attempts/phone scoping), #238 (7-minute wait + urgent alert),
  #239 (private evidence), #240 (retention + disputes + purge), #241 (atomic declaration),
  #242 (cross-role E2E + docs)
- Stage-3 cancellation authority: `src/lib/cancellation.ts`,
  `src/app/actions/orderActions.ts` (`cancelOrder`), `src/lib/riderPayout.ts`
  (`stripReturnPayOnCancel`), `src/lib/batchDissolution.ts` (`dissolveBatchForOrder`)
- Settlement ledger: `supabase/migrations/20261230000000_rider_settlement_ledger.sql`

## Environment / target

- Hosted test Supabase project configured in `.env` / `.env.e2e` (never production).
- Additive migrations only: `20261231020000`, `20261231020100`, `20261231020200`,
  `20261231020300`, `20261231020400`.
  Applied via `node scripts/apply_migrations.mjs` (destructive migration is skipped).
- No real 7-minute waits: tests advance DB wait timestamps within the `+7 minutes
  exactly` constraint (both `wait_started_at` and `wait_expires_at` shift together).

## Fixtures (exact identifiers / rules)

| Fixture | Values |
|---|---|
| Tenant | `NEXT_PUBLIC_RESTO_ID` tenant resolved from `restaurants` table |
| Order total / fee / delivery | ₹500 total, ₹20 cancellation fee, ₹40 delivery fee |
| Online payment | `payment_method='online'`, `payment_status='paid'`, `razorpay_payment_id='pay_TEST_<suffix>'` (Razorpay SDK mocked in unit/integration) |
| COD order | `payment_method='cod'`, `payment_status='pending'`, `razorpay_payment_id=null` |
| Stage-3 expected refund | `500 - min(20, 500) - min(40, 480) = 440` gross |
| Rider payout before declaration | base ₹40 + return ₹8 + peak ₹4 = ₹52 (stored `rider_earning=52`, `rider_base_pay=40`, `rider_return_pay=8`, `rider_peak_pay=4`) |
| Rider payout after declaration | `rider_earning=40`, `rider_return_pay=0`, `rider_peak_pay=0`; return-leg earning ₹30 once → total ₹70 |
| Arrival tolerance | 200 m; location age ≤ 60 s by DB clock |
| Wait window | exactly 420 s (`wait_expires_at = wait_started_at + interval '7 minutes'`) |
| Evidence | private bucket `customer-unavailable-evidence`, key `customer-unavailable/<orderId>/<caseId>/evidence.<ext>`; max 10 MB; jpeg/png/webp/avif magic bytes |
| Retention | 7 days after resolution or after dispute closure, DB clock; evidence alone purged |
| E2E fixtures | prefix `E2E CU <suffix>` customer name, unique phone `96xxxxxxxx`; rider `E2E CU Rider <suffix>`; order scoped in owner cancelled list with `?view=cancelled&cancelled_q=<customer name or suffix>` |

Fixture IDs are generated at runtime by integration/E2E helpers and registered in
suite-scoped cleanup arrays (`createdOrderIds`, `resources.orderIds`,
`resources.riderIds`, `resources.customerPhones`). Every test deletes its own rows:
`deleteOrder` cascades cases/call attempts/outbox/returns, removes evidence storage
objects, then customers by phone, then riders (after orders are gone).

## Steps and pass/fail criteria

### 1. Ticket #237 — arrival, call attempts, phone scoping

Fixture: seeded `out_for_delivery` order with `pickup_otp_verified_at` set, rider
assigned, order lat/lng = customer point; rider `current_location` at customer point.

| Step | Expected | Result |
|---|---|---|
| Record arrival as assigned rider at fresh location within 200 m | success; `orders.customer_arrival_at` set, lat/lng stored; status still `out_for_delivery` | Pass — `arrival-wait.test.ts` (#237 suite) |
| Repeat arrival | success; original arrival timestamp/location unchanged | Pass — `arrival-wait.test.ts` (#237 suite, idempotent arrival) |
| Arrival by wrong rider / unverified pickup / non-out_for_delivery | refused; no arrival stored | Pass — `arrival-wait.test.ts` (#237 suite) |
| Arrival with location older than 60 s by DB clock, or >200 m away, or missing | refused with reason; no arrival stored | Pass — `arrival-wait.test.ts` (#237 suite) |
| Record call attempt twice | rows with sequences 1, 2 and DB timestamps; wrong rider refused | Pass — `arrival-wait.test.ts` (call-attempt test) |
| Rider dashboard active order | `customer_phone` present only for `out_for_delivery` + pickup verified | Pass — `arrival-wait.test.ts` (phone scoping test) |
| Pending return | `customer_phone` present while `order_returns.status='pending'`; absent after returned/force_closed | Pass — `arrival-wait.test.ts` (phone scoping test) |
| Delivery location freshness | stale fix refused using DB clock, fresh fix accepted | Pass — `arrival-wait.test.ts` (delivery-location freshness test) |

### 2. Ticket #238 — 7-minute wait + urgent alert

| Step | Expected | Result |
|---|---|---|
| Start wait before arrival or before 1 call attempt | refused; no case created | Pass — `arrival-wait.test.ts` (invalid-starts test) |
| Start wait after arrival + 1 attempt | case row created, `wait_expires_at = wait_started_at + 7 min`, outbox row `customer_unavailable_alert` pending | Pass — `arrival-wait.test.ts` (7-minute case test) |
| Repeat start | returns existing case; `wait_started_at`/`wait_expires_at` unchanged (no restart) | Pass — `arrival-wait.test.ts` + `customerUnavailableActions.test.ts` |
| Delivery during active wait | case auto-closes `resolved/delivered`; no order cancel, refund, or return | Pass — `arrival-wait.test.ts` (auto-close test) |
| Customer/admin cancel during active wait | case auto-closes `resolved/cancelled` | Pass — `arrival-wait.test.ts` (auto-close test) |
| Urgent alert worker: consent withdrawn | outbox row skipped `Consent withdrawn`; rider sees alert not sent; timer/declaration unaffected | Pass — `arrival-wait.test.ts` (dispatch test) + `whatsappOutbox.test.ts` |
| Urgent alert worker: template env unset | row failed with unconfigured message; no send call | Pass — `arrival-wait.test.ts` (dispatch test) + `whatsappOutbox.test.ts` |
| Urgent alert worker: configured + send succeeds | row sent with provider message id | Pass — `arrival-wait.test.ts` (dispatch test) + `whatsappOutbox.test.ts` |
| Urgent alert worker: retryable / terminal send error | retry scheduled or failed recorded; declaration unaffected | Pass — `arrival-wait.test.ts` (dispatch test) + `whatsappOutbox.test.ts` |
| Immediate dispatch kick | start wait schedules `after()` worker run | Pass — `customerUnavailableActions.test.ts` (kick only on new wait) |
| Tracker warning | out_for_delivery + active wait returns `customerUnavailable.waitActive=true` and `alertSent` without claiming receipt | Pass — `arrival-wait.test.ts` (tracking warning test) |

### 3. Ticket #239 — private evidence

| Step | Expected | Result |
|---|---|---|
| Bucket | `customer-unavailable-evidence` exists with `public=false`; anon cannot read/upload | Pass — `evidence-review.test.ts` (private bucket test) |
| Upload before wait elapsed / by wrong rider / non-image bytes / >10 MB / bad extension | refused; no metadata stored | Pass — `evidence-review.test.ts` (preconditions/validation test) |
| Upload valid JPEG after wait elapsed by case rider | object stored at keyed path; case metadata populated | Pass — `evidence-review.test.ts` (upload/key test) |
| Signed URL for case rider | short-lived signed URL generated; anon/direct anon URL denied | Pass — `evidence-review.test.ts` (upload/key test) |
| Signed URL for admin owner | short-lived signed URL generated | Pass — `evidence-review.test.ts` (upload/key test) + owner E2E signed URL fetch |
| Signed URL for other rider | refused | Pass — `evidence-review.test.ts` (upload/key test) |
| Upload UI failure | error shown + call-restaurant link; declaration stays blocked | Pass — `CustomerUnavailablePanel.test.tsx` (upload error test) |
| Owner review | timeline shows arrival, attempts with times, wait start/expiry, declaration, alert status, evidence signed link, financial outcome | Pass — `evidence-review.test.ts` (owner timeline test) + `CustomerUnavailableCasePanel.test.tsx` |

### 4. Ticket #240 — retention, disputes, purge

| Step | Expected | Result |
|---|---|---|
| Case resolved 8 days ago, no dispute | eligible for purge | Pass — `retention-dispute.test.ts` (purge eligibility) |
| Case resolved 6 days ago | not eligible | Pass — `retention-dispute.test.ts` (purge eligibility) |
| Case resolved 8 days ago with open dispute | not eligible | Pass — `retention-dispute.test.ts` (purge eligibility) |
| Dispute closed yesterday | not eligible (7-day clock restarted at closure) | Pass — `retention-dispute.test.ts` (dispute clock test) |
| Dispute closed 8 days ago | eligible | Pass — `retention-dispute.test.ts` (dispute clock test) |
| Purge job removes object, clears path, keeps case/financial rows | object gone, `evidence_object_path=null`, `evidence_purged_at` set, case + order + earnings remain | Pass — `retention-dispute.test.ts` (purge job test) |
| Missing object | treated as deleted; path cleared | Pass — `retention-dispute.test.ts` (purge job test) |
| Storage error | path retained for retry; not counted purged | Pass — `retention-dispute.test.ts` (purge job test) |
| Dispute opened after listing but before mark | mark RPC refuses; evidence path retained | Pass — `retention-dispute.test.ts` (purge job test) |
| Unauthorized cron request | 401/503; no purge | Pass — `customer-unavailable-retention-route.test.ts` |
| Re-run purge | idempotent no-op | Pass — `retention-dispute.test.ts` (purge job test) |

### 5. Ticket #241 — atomic declaration

| Step | Expected | Result |
|---|---|---|
| Declaration before 7 min elapsed / <2 attempts / no evidence / no arrival / wrong rider / unverified pickup / not out_for_delivery | refused; order, case, returns, earnings unchanged | Pass — `declaration.test.ts` (refusal test) + `customerUnavailableActions.test.ts` |
| Start 19:00, second attempt 19:09, declare 19:09 (wait start unchanged) | allowed; timer not restarted | Pass — `declaration.test.ts` (online declaration test) + `arrival-wait.test.ts` (late attempt does not shift timers) |
| Valid online declaration (₹500/₹20/₹40, base 40+return 8+peak 4) | single transaction: order cancelled `cancelled_by='customer_unreachable'`, stage 3, refund 440, payment `requires_refund`; return pending with ₹30 return leg; order earnings 40/0/0; case declared; earnings facts `cancelled_after_pickup` = 40 (base 40, return 0, peak 0); return leg fact = 30 once after handback | Pass — `declaration.test.ts` (online declaration test) + E2E |
| Return clock | `order_returns.created_at` = declaration time | Pass — `declaration.test.ts` (online declaration test) + E2E |
| Handback verification | return status returned; return-leg fact ₹30 once; total rider earnings ₹70; repeat verification no double credit | Pass — `declaration.test.ts` (online declaration test) + E2E |
| Retry declaration | returns saved result; no second return/refund/fact | Pass — `declaration.test.ts` (online declaration test) + `customerUnavailableActions.test.ts` (retry no double refund) |
| Concurrent declarations (2 parallel RPC calls) | exactly one declares; other returns saved/refused; one return; one refund entitlement | Pass — `declaration.test.ts` (concurrency test) |
| Delivery race vs declaration | one terminal outcome wins; case resolved/declared consistently; no double payout/refund | Pass — `declaration.test.ts` (race test) |
| Unpaid COD declaration | order cancelled, return pending, no refund (`payment_status` stays `pending`, no refund flag/execution) | Pass — `declaration.test.ts` (COD test) |
| Batch second stop (stop 1 active) | refused `stop_1_active`; stop 1 delivered/cancelled → allowed | Pass — `declaration.test.ts` (batch stop test) |
| Batch declaration | sibling cleanup via existing batch cleanup; sibling continues independently | Pass — `declaration.test.ts` (sibling release test) |
| Return creation failure | declaration rolls back entirely; order stays `out_for_delivery`; retry allowed | Pass — `declaration.test.ts` (rollback test) |
| Cancelled-order view | source label "Customer unavailable (rider-reported)" | Pass — `CancelledOrderCard.test.tsx` + `evidence-review.test.ts` + E2E |
| Refund execution | existing `executeRefund` called once after commit; handback independent | Pass — `customerUnavailableActions.test.ts` (refund chain/retry + provider-unavailable warning) + `declaration.test.ts` |

### 6. Ticket #242 — browser E2E + docs

| Step | Expected | Result |
|---|---|---|
| Rider login/geolocation at customer point, seeded out_for_delivery order | rider sees phone, arrives, records call attempt, starts wait | Pass — `customer-unavailable.spec.ts` (prod build, 1/1) |
| Wait elapsed (fixture DB shift) | countdown elapsed state; delivery button still available | Pass — `customer-unavailable.spec.ts` |
| Evidence upload via cropped file input | upload succeeds; owner review shows signed evidence link | Pass — `customer-unavailable.spec.ts` |
| Declaration | order cancelled; pending return with phone retained for rider | Pass — `customer-unavailable.spec.ts` |
| Owner cancelled list (`?view=cancelled&cancelled_q=<name or suffix>`) | card shows rider-reported source label, timeline, attempts, wait, declaration, alert status, financial outcome, dispute controls | Pass — `customer-unavailable.spec.ts` + `CustomerUnavailableCasePanel.test.tsx` |
| Rider handback | return verified via owner code; return-leg credited once | Pass — `customer-unavailable.spec.ts` |
| Cleanup | seeded orders/rider/customers/objects removed | Pass — `customer-unavailable.spec.ts` teardown (`deleteOrder` removes evidence objects) |
| Decision record + glossary | ADR 0008 added and indexed; domain terms added to `GLOSSARY.md` | Pass — `docs/adr/0008-customer-unavailable-flow.md`, `docs/adr/README.md`, `GLOSSARY.md` |

## Results summary

- Hosted integration (`npx vitest run --config vitest.integration.config.ts src/tests/integration/customer-unavailable`): 4 files, 23/23 passed (arrival-wait 8, evidence-review 4, retention-dispute 2, declaration 9).
- Unit/component: 9 related files, 80/80 passed (customer-unavailable action/components/lib/route + CancelledOrderCard + shared whatsappOutbox).
- Browser E2E (`E2E_WEB_SERVER=prod npx playwright test src/tests/e2e/customer-unavailable.spec.ts --reporter=list`): 1/1 passed (37.4s).
- `npm run typecheck`: passed.

## Write risk

- Hosted test DB only; additive DDL + service-role RPCs; no destructive migration.
- Live-DB writes are test-scoped orders, cases, attempts, outbox rows, return rows,
  storage objects under `customer-unavailable/<orderId>/` and rider_earnings facts
  for test riders (cleaned via existing ledger cleanup).
- E2E does not call real Razorpay; online order seeded without provider payment id,
  refund stays queued (`requires_refund`) and is asserted as entitlement.
- WhatsApp sends are mocked in unit tests / unconfigured in E2E → alert recorded
  unsent, no external message.

## Cleanup

- `deleteOrder` deletes `customer_unavailable_cases` (cascades call attempts),
  `whatsapp_outbox`, `order_return_otps`, `order_returns`, pickup codes, items, order,
  and removes evidence storage objects.
- Storage objects created by tests are removed in test teardown via service-role
  `storage.from(bucket).remove([path])`.
- Rider ledger rows removed by existing `deleteLedgerRowsForRider`.
- No global settings mutated except test-scoped rows restored in teardown.

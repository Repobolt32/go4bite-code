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
- Additive migrations only: `20261231020000`, `20261231020100`, `20261231020200`.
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
| E2E fixtures | prefix `E2E CU <suffix>` customer name, unique phone `96xxxxxxxx`; rider `E2E CU Rider <suffix>`; order scoped in owner cancelled list with `?q=<friendly_id or suffix>` |

Fixture IDs are generated at runtime by integration/E2E helpers and registered in
suite-scoped cleanup arrays (`createdOrderIds`, `resources.orderIds`,
`resources.riderIds`, `resources.customerPhones`). Every test deletes its own rows:
`deleteOrder` cascades cases/call attempts/outbox/returns, then customers by phone,
then riders (after orders are gone).

## Steps and pass/fail criteria

### 1. Ticket #237 — arrival, call attempts, phone scoping

Fixture: seeded `out_for_delivery` order with `pickup_otp_verified_at` set, rider
assigned, order lat/lng = customer point; rider `current_location` at customer point.

| Step | Expected | Result |
|---|---|---|
| Record arrival as assigned rider at fresh location within 200 m | success; `orders.customer_arrival_at` set, lat/lng stored; status still `out_for_delivery` | to be run |
| Repeat arrival | success; original arrival timestamp/location unchanged | to be run |
| Arrival by wrong rider / unverified pickup / non-out_for_delivery | refused; no arrival stored | to be run |
| Arrival with location older than 60 s by DB clock, or >200 m away, or missing | refused with reason; no arrival stored | to be run |
| Record call attempt twice | rows with sequences 1, 2 and DB timestamps; wrong rider refused | to be run |
| Rider dashboard active order | `customer_phone` present only for `out_for_delivery` + pickup verified | to be run |
| Pending return | `customer_phone` present while `order_returns.status='pending'`; absent after returned/force_closed | to be run |
| Delivery location freshness | stale fix refused using DB clock, fresh fix accepted | to be run |

### 2. Ticket #238 — 7-minute wait + urgent alert

| Step | Expected | Result |
|---|---|---|
| Start wait before arrival or before 1 call attempt | refused; no case created | to be run |
| Start wait after arrival + 1 attempt | case row created, `wait_expires_at = wait_started_at + 7 min`, outbox row `customer_unavailable_alert` pending | to be run |
| Repeat start | returns existing case; `wait_started_at`/`wait_expires_at` unchanged (no restart) | to be run |
| Delivery during active wait | case auto-closes `resolved/delivered`; no order cancel, refund, or return | to be run |
| Customer/admin cancel during active wait | case auto-closes `resolved/cancelled` | to be run |
| Urgent alert worker: consent withdrawn | outbox row skipped `Consent withdrawn`; rider sees alert not sent; timer/declaration unaffected | to be run |
| Urgent alert worker: template env unset | row failed with unconfigured message; no send call | to be run |
| Urgent alert worker: configured + send succeeds | row sent with provider message id | to be run |
| Urgent alert worker: retryable / terminal send error | retry scheduled or failed recorded; declaration unaffected | to be run |
| Immediate dispatch kick | start wait schedules `after()` worker run | to be run |
| Tracker warning | out_for_delivery + active wait returns `customerUnavailable.waitActive=true` and `alertSent` without claiming receipt | to be run |

### 3. Ticket #239 — private evidence

| Step | Expected | Result |
|---|---|---|
| Bucket | `customer-unavailable-evidence` exists with `public=false`; anon cannot read/upload | to be run |
| Upload before wait elapsed / by wrong rider / non-image bytes / >10 MB / bad extension | refused; no metadata stored | to be run |
| Upload valid JPEG after wait elapsed by case rider | object stored at keyed path; case metadata populated | to be run |
| Signed URL for case rider | short-lived signed URL generated; anon/direct anon URL denied | to be run |
| Signed URL for admin owner | short-lived signed URL generated | to be run |
| Signed URL for other rider | refused | to be run |
| Upload UI failure | error shown + call-restaurant link; declaration stays blocked | to be run |
| Owner review | timeline shows arrival, attempts with times, wait start/expiry, declaration, alert status, evidence signed link, financial outcome | to be run |

### 4. Ticket #240 — retention, disputes, purge

| Step | Expected | Result |
|---|---|---|
| Case resolved 8 days ago, no dispute | eligible for purge | to be run |
| Case resolved 6 days ago | not eligible | to be run |
| Case resolved 8 days ago with open dispute | not eligible | to be run |
| Dispute closed yesterday | not eligible (7-day clock restarted at closure) | to be run |
| Dispute closed 8 days ago | eligible | to be run |
| Purge job removes object, clears path, keeps case/financial rows | object gone, `evidence_object_path=null`, `evidence_purged_at` set, case + order + earnings remain | to be run |
| Missing object | treated as deleted; path cleared | to be run |
| Storage error | path retained for retry; not counted purged | to be run |
| Dispute opened after listing but before mark | mark RPC refuses; evidence path retained | to be run |
| Unauthorized cron request | 401/503; no purge | to be run |
| Re-run purge | idempotent no-op | to be run |

### 5. Ticket #241 — atomic declaration

| Step | Expected | Result |
|---|---|---|
| Declaration before 7 min elapsed / <2 attempts / no evidence / no arrival / wrong rider / unverified pickup / not out_for_delivery | refused; order, case, returns, earnings unchanged | to be run |
| Start 19:00, second attempt 19:09, declare 19:09 (wait start unchanged) | allowed; timer not restarted | to be run |
| Valid online declaration (₹500/₹20/₹40, base 40+return 8+peak 4) | single transaction: order cancelled `cancelled_by='customer_unreachable'`, stage 3, refund 440, payment `requires_refund`; return pending with ₹30 return leg; order earnings 40/0/0; case declared; earnings facts `cancelled_after_pickup` = 40 (base 40, return 0, peak 0); return leg fact = 30 once after handback | to be run |
| Return clock | `order_returns.created_at` = declaration time | to be run |
| Handback verification | return status returned; return-leg fact ₹30 once; total rider earnings ₹70; repeat verification no double credit | to be run |
| Retry declaration | returns saved result; no second return/refund/fact | to be run |
| Concurrent declarations (2 parallel RPC calls) | exactly one declares; other returns saved/refused; one return; one refund entitlement | to be run |
| Delivery race vs declaration | one terminal outcome wins; case resolved/declared consistently; no double payout/refund | to be run |
| Unpaid COD declaration | order cancelled, return pending, no refund (`payment_status` stays `pending`, no refund flag/execution) | to be run |
| Batch second stop (stop 1 active) | refused `stop_1_active`; stop 1 delivered/cancelled → allowed | to be run |
| Batch declaration | sibling cleanup via existing batch cleanup; sibling continues independently | to be run |
| Return creation failure | declaration rolls back entirely; order stays `out_for_delivery`; retry allowed | to be run |
| Cancelled-order view | source label "Customer unavailable (rider-reported)" | to be run |
| Refund execution | existing `executeRefund` called once after commit; handback independent | to be run |

### 6. Ticket #242 — browser E2E + docs

| Step | Expected | Result |
|---|---|---|
| Rider login/geolocation at customer point, seeded out_for_delivery order | rider sees phone, arrives, records call attempt, starts wait | to be run |
| Wait elapsed (fixture DB shift) | countdown elapsed state; delivery button still available | to be run |
| Evidence upload via cropped file input | upload succeeds; owner review shows signed evidence link | to be run |
| Declaration | order cancelled; pending return with phone retained for rider | to be run |
| Owner cancelled list (`?q=`) | card shows rider-reported source label, timeline, attempts, wait, declaration, alert status, financial outcome, dispute controls | to be run |
| Rider handback | return verified via owner code; return-leg credited once | to be run |
| Cleanup | seeded orders/rider/customers/objects removed | to be run |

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
  `whatsapp_outbox`, `order_return_otps`, `order_returns`, pickup codes, items, order.
- Storage objects created by tests are removed in test teardown via service-role
  `storage.from(bucket).remove([path])`.
- Rider ledger rows removed by existing `deleteLedgerRowsForRider`.
- No global settings mutated except test-scoped rows restored in teardown.
